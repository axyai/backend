/**
 * Retrieval by meaning, when the operators set EMBEDDING_PROVIDER (embedding-providers.ts): every passage of a paper, a recording, or a linked file is embedded in the background and its vector stored beside it, and a question is embedded as it is asked so its candidates can be ranked by meaning as well as by their words (retrieval-store.ts, fuseByMeaning in retrieval.ts). With no provider set nothing here runs, no passage leaves the server, and retrieval is the full-text search alone.
 *
 * People's passages are their private papers, so they go to a provider only on the platform's key, by the operators' choice of setting EMBEDDING_PROVIDER; a person's own model key is never used for this. Outside production nothing is embedded unless AI_CHAT_LIVE_IN_DEV=true, the rule that keeps the platform's chat keys unspent while developing.
 *
 * The queue is the database: a passage needs embedding while its `embedding_model` is not the current label (never embedded, or embedded with another model or size), which the index on that column finds. The worker takes a batch of EMBED_BATCH passages at a time, papers first, then recordings, then linked files, sends them in one request, and stores each vector with the label. It starts when a reader says it wrote passages (embedding-queue.ts), sweeps every few minutes for what nobody announced (a linked file, a restart part way, a model changed, the passages that were there before), and so backfills on its own. A provider that is limiting requests or failing is tried again after 30 seconds, 2 minutes, and 10 minutes, then left to the next sweep; one that refuses the key is left to the next sweep at once. A batch the provider refuses as a request (400) is sent again one passage at a time, and a passage it still refuses is labelled with no vector, so it is never sent again and never blocks the queue. Two copies of the API may embed the same batch at once; both write the same vector, so that costs a call and nothing else.
 *
 * Every call is counted in ai_usage, as the chat's are: the platform's key, the provider and model, and the tokens, under the person whose passages they were (a batch of several people's passages is one row each, the tokens shared by length) or who asked the question.
 */
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AiUsageService } from '../ai-usage.service';
import type { MeaningSearch } from '../retrieval-store';
import {
  EMBED_BATCH,
  EmbeddingError,
  embedTexts,
  embeddingConfig,
  type EmbedInput,
  type EmbeddingConfig,
} from './embedding-providers';
import { toBytes } from './embedding-vectors';
import { onPassagesWritten } from './embedding-queue';

/** The passage tables, in the order the worker empties them. */
export const PASSAGE_TABLES = [
  'pdf_chunks',
  'recording_passages',
  'source_passages',
] as const;
export type PassageTable = (typeof PASSAGE_TABLES)[number];

/** A passage waiting for its vector: its text, the title of what it is from, and whose it is (for usage). */
export interface PendingPassage {
  id: string;
  text: string;
  title: string | null;
  owner: string;
}

/** Where the worker reads passages to embed and writes their vectors; the database in the app, a list in tests. */
export interface EmbeddingStore {
  pending(
    table: PassageTable,
    tag: string,
    limit: number,
  ): Promise<PendingPassage[]>;
  /** Stores each passage's vector with the label; a null vector marks a passage the provider would not embed. */
  save(
    table: PassageTable,
    tag: string,
    rows: Array<{ id: string; vector: Float32Array | null }>,
  ): Promise<void>;
  /** How many passages there are, and how many carry the current label, for the operators' panel. */
  progress(tag: string): Promise<{ passages: number; embedded: number }>;
}

/** Labels other than `tag`, written so the index on embedding_model answers it (a range on each side of the label, and the nulls). */
const notLabelled = (column: string, tag: string) =>
  Prisma.sql`(${Prisma.raw(column)} IS NULL OR ${Prisma.raw(column)} < ${tag} OR ${Prisma.raw(column)} > ${tag})`;

/** The database as the worker's store. Passages of papers, recordings, and linked sources in the trash, and old versions of linked files (kept only for their citations, never searched), wait until they are back. */
export function prismaEmbeddingStore(
  prisma: Pick<PrismaService, '$queryRaw' | '$executeRaw' | '$transaction'>,
): EmbeddingStore {
  return {
    async pending(table, tag, limit) {
      if (table === 'pdf_chunks')
        return prisma.$queryRaw<PendingPassage[]>`
          SELECT c.id, c.text, p.file_name AS title, p.uploaded_by AS owner
          FROM pdf_chunks c
          JOIN pdfs p ON p.id = c.pdf_id
          WHERE ${notLabelled('c.embedding_model', tag)}
            AND p.is_active AND p.deleted_at IS NULL
          LIMIT ${limit}`;
      if (table === 'recording_passages')
        return prisma.$queryRaw<PendingPassage[]>`
          SELECT rp.id, rp.text, r.title, r.created_by AS owner
          FROM recording_passages rp
          JOIN recordings r ON r.id = rp.recording_id
          WHERE ${notLabelled('rp.embedding_model', tag)}
            AND r.deleted_at IS NULL
          LIMIT ${limit}`;
      return prisma.$queryRaw<PendingPassage[]>`
        SELECT sp.id, sp.text, f.path AS title, s.added_by AS owner
        FROM source_passages sp
        JOIN source_files f ON f.id = sp.file_id AND f.current
        JOIN linked_sources s ON s.id = f.source_id
        WHERE ${notLabelled('sp.embedding_model', tag)}
        LIMIT ${limit}`;
    },
    async save(table, tag, rows) {
      if (!rows.length) return;
      const name = Prisma.raw(`"${table}"`);
      await prisma.$transaction(
        rows.map(
          (row) => prisma.$executeRaw`
            UPDATE ${name}
            SET embedding = ${row.vector ? toBytes(row.vector) : null}, embedding_model = ${tag}
            WHERE id = ${row.id}`,
        ),
      );
    },
    async progress(tag) {
      const [row] = await prisma.$queryRaw<
        Array<{ passages: bigint | number; embedded: bigint | number }>
      >`
        SELECT
          (SELECT count(*) FROM pdf_chunks) + (SELECT count(*) FROM recording_passages) + (SELECT count(*) FROM source_passages) AS passages,
          (SELECT count(*) FROM pdf_chunks WHERE embedding_model = ${tag})
            + (SELECT count(*) FROM recording_passages WHERE embedding_model = ${tag})
            + (SELECT count(*) FROM source_passages WHERE embedding_model = ${tag}) AS embedded`;
      return {
        passages: Number(row?.passages ?? 0),
        embedded: Number(row?.embedded ?? 0),
      };
    },
  };
}

/** Waits before the next try when the provider is limiting requests or failing. */
export const RETRY_WAITS_MS = [30_000, 2 * 60_000, 10 * 60_000];
const SWEEP_MS = 5 * 60_000;
const FIRST_SWEEP_MS = 30_000;
/** A question's vector is given this long; past it the answer goes on with the words alone. */
const QUESTION_TIMEOUT_MS = 8_000;
/** Questions' vectors kept, so asking again (a regeneration, a fusion) is not a second call. */
const QUESTION_CACHE = 500;

@Injectable()
export class EmbeddingsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(EmbeddingsService.name);
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly questions = new Map<string, Float32Array>();
  /** The last failure logged, so a sweep that fails the same way every five minutes says so once. */
  private lastWarning = '';
  /** Replaced in tests: the HTTP layer, the waits, and where passages are read and written. */
  fetch: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args);
  wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
  store: EmbeddingStore;

  constructor(
    private readonly config: ConfigService,
    prisma: PrismaService,
    private readonly usage: AiUsageService,
  ) {
    this.store = prismaEmbeddingStore(prisma);
  }

  /** The provider, model, and key from the environment, or null when none is set. */
  get settings(): EmbeddingConfig | null {
    return embeddingConfig((name) => this.config.get<string>(name));
  }

  /** The settings when passages may be sent now: a provider is set, and this is production or AI_CHAT_LIVE_IN_DEV=true. */
  get active(): EmbeddingConfig | null {
    const settings = this.settings;
    if (!settings) return null;
    const live =
      this.config.get<string>('NODE_ENV') === 'production' ||
      this.config.get<string>('AI_CHAT_LIVE_IN_DEV') === 'true';
    return live ? settings : null;
  }

  onModuleInit() {
    // Tests run each step by hand; nothing in them should reach a provider on a timer.
    if (process.env.NODE_ENV === 'test') return;
    onPassagesWritten(() => this.kick());
    setTimeout(() => this.kick(), FIRST_SWEEP_MS).unref();
    this.timer = setInterval(() => this.kick(), SWEEP_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    this.stopped = true;
    onPassagesWritten(null);
    if (this.timer) clearInterval(this.timer);
  }

  /** Ranking by meaning for one person's question, or null when embeddings are off. */
  meaningFor(userId: string): MeaningSearch | null {
    if (!this.active) return null;
    return {
      embedQuestion: (question) => this.embedQuestion(question, userId),
    };
  }

  /** The question's vector, from the cache or one call; null when embeddings are off or the call fails, so the answer goes on with the words alone. */
  async embedQuestion(
    question: string,
    userId: string,
  ): Promise<{ vector: Float32Array; tag: string } | null> {
    const settings = this.active;
    const text = question.trim().slice(0, 8_000);
    if (!settings || !text) return null;
    const key = `${settings.tag}\n${text}`;
    const cached = this.questions.get(key);
    if (cached) {
      this.questions.delete(key);
      this.questions.set(key, cached);
      return { vector: cached, tag: settings.tag };
    }
    const started = Date.now();
    try {
      const result = await embedTexts(settings, [{ text }], 'query', {
        fetch: this.fetch,
        signal: AbortSignal.timeout(QUESTION_TIMEOUT_MS),
      });
      await this.record(settings, userId, result.tokens, started, true);
      const vector = result.vectors[0];
      this.questions.set(key, vector);
      if (this.questions.size > QUESTION_CACHE) {
        const oldest = this.questions.keys().next();
        if (!oldest.done) this.questions.delete(oldest.value);
      }
      return { vector, tag: settings.tag };
    } catch (err) {
      await this.record(settings, userId, 0, started, false);
      this.warn(`A question could not be embedded: ${describe(err)}`);
      return null;
    }
  }

  /** Starts the worker if it is not running; if it is, it looks for more when it finishes. Does nothing while embeddings are off. */
  kick() {
    if (this.stopped || !this.active) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain()
      .catch((err: unknown) =>
        this.warn(`Embedding passages stopped: ${describe(err)}`),
      )
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Resolves when the current run (if any) is over. */
  async idle() {
    while (this.running) await this.running;
  }

  /** Embeds batches until nothing is waiting, the provider gives up, or the server stops. */
  async drain() {
    let failures = 0;
    for (;;) {
      if (this.stopped) return;
      try {
        if (!(await this.step())) return;
        failures = 0;
      } catch (err) {
        // A refusal says whether waiting helps; anything else (the network, a garbled answer, the database) is worth a few more tries.
        const retryable = err instanceof EmbeddingError ? err.retryable : true;
        if (!retryable || failures >= RETRY_WAITS_MS.length) {
          this.warn(
            `Embedding passages paused until the next sweep: ${describe(err)}`,
          );
          return;
        }
        await this.wait(RETRY_WAITS_MS[failures++]);
      }
    }
  }

  /** Embeds one batch from the first table with passages waiting. False when none is waiting anywhere (or embeddings are off). */
  async step(): Promise<boolean> {
    const settings = this.active;
    if (!settings) return false;
    for (const table of PASSAGE_TABLES) {
      const rows = await this.store.pending(table, settings.tag, EMBED_BATCH);
      if (!rows.length) continue;
      await this.embedBatch(settings, table, rows);
      return true;
    }
    return false;
  }

  private async embedBatch(
    settings: EmbeddingConfig,
    table: PassageTable,
    rows: PendingPassage[],
  ) {
    // A passage with no text has nothing to embed; it is labelled so it is not read again.
    const empty = rows.filter((row) => !row.text?.trim());
    const full = rows.filter((row) => row.text?.trim());
    if (empty.length)
      await this.store.save(
        table,
        settings.tag,
        empty.map((row) => ({ id: row.id, vector: null })),
      );
    if (!full.length) return;
    try {
      await this.embedAndSave(settings, table, full);
    } catch (err) {
      if (!(err instanceof EmbeddingError) || err.status !== 400) throw err;
      // One passage the provider will not take fails the whole request: each is sent alone, and one refused alone is set aside.
      for (const row of full) {
        try {
          await this.embedAndSave(settings, table, [row]);
        } catch (single) {
          if (!(single instanceof EmbeddingError) || single.status !== 400)
            throw single;
          await this.store.save(table, settings.tag, [
            { id: row.id, vector: null },
          ]);
        }
      }
    }
  }

  private async embedAndSave(
    settings: EmbeddingConfig,
    table: PassageTable,
    rows: PendingPassage[],
  ) {
    const inputs: EmbedInput[] = rows.map((row) => ({
      text: row.text,
      title: row.title,
    }));
    const started = Date.now();
    let result: Awaited<ReturnType<typeof embedTexts>>;
    try {
      result = await embedTexts(settings, inputs, 'document', {
        fetch: this.fetch,
      });
    } catch (err) {
      await this.recordShared(settings, rows, 0, started, false);
      throw err;
    }
    await this.store.save(
      table,
      settings.tag,
      rows.map((row, i) => ({ id: row.id, vector: result.vectors[i] })),
    );
    await this.recordShared(settings, rows, result.tokens, started, true);
  }

  /** One usage row for each person whose passages were in the call, the tokens shared by the length of their text. */
  private async recordShared(
    settings: EmbeddingConfig,
    rows: PendingPassage[],
    tokens: number,
    started: number,
    ok: boolean,
  ) {
    const lengths = new Map<string, number>();
    for (const row of rows)
      lengths.set(row.owner, (lengths.get(row.owner) ?? 0) + row.text.length);
    const total = [...lengths.values()].reduce((a, b) => a + b, 0) || 1;
    for (const [owner, length] of lengths)
      await this.record(
        settings,
        owner,
        Math.round((tokens * length) / total),
        started,
        ok,
      );
  }

  private record(
    settings: EmbeddingConfig,
    userId: string,
    tokens: number,
    started: number,
    ok: boolean,
  ) {
    return this.usage.record({
      userId,
      provider: settings.provider,
      model: settings.model,
      requests: 1,
      inputTokens: tokens,
      outputTokens: 0,
      durationMs: Date.now() - started,
      ok,
      keySource: 'platform',
    });
  }

  /** How far the passages are embedded with the current settings, for the operators' panel; null when no provider is set. */
  async progress(): Promise<{
    provider: string;
    model: string;
    live: boolean;
    passages: number;
    embedded: number;
  } | null> {
    const settings = this.settings;
    if (!settings) return null;
    const counts = await this.store.progress(settings.tag);
    return {
      provider: settings.provider,
      model: settings.model,
      live: !!this.active,
      ...counts,
    };
  }

  private warn(message: string) {
    if (message === this.lastWarning) return;
    this.lastWarning = message;
    this.logger.warn(message);
  }
}

/** A failure in a few plain words, never the provider's body or the key. */
function describe(err: unknown): string {
  if (err instanceof EmbeddingError)
    return err.status === 401 || err.status === 403
      ? `the provider refused the key (HTTP ${err.status})`
      : `the provider answered HTTP ${err.status}`;
  const e = err as { name?: string; message?: string };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError')
    return 'the provider took too long';
  return e?.message ? e.message.slice(0, 200) : 'unknown error';
}
