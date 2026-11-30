/**
 * What the connections code keeps, as one typed interface, so the services say what they need and not how the database gives it: a person's connected accounts with their sealed tokens, round trips that were started, what chats and projects are linked to, and the files read from those links. PrismaConnectionsStore is the database; the tests use the in-memory one beside the specs (memory-store.testing-spec.ts), which keeps the same rules. Access to a chat or a project is checked by the services before any of this is called.
 */
import type { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import type { ProviderId } from './connection-providers';
import type { FileKind } from './source-files';
import type { LinkTarget } from './providers/provider';
import { passagesWritten } from '../ai/embeddings/embedding-queue';

export interface ConnectionRow {
  id: string;
  user_id: string;
  provider: string;
  account_id: string;
  account_label: string;
  sealed_access: string;
  sealed_refresh: string | null;
  access_expires_at: Date | null;
  refresh_expires_at: Date | null;
  status: string;
  last_error: string | null;
  refreshed_at: Date | null;
  created_at: Date;
  /** For a provider synced into the library (zotero/zotero.store.ts writes these). */
  sync_cursor?: string | null;
  sync_status?: string | null;
  sync_error?: string | null;
  sync_summary?: unknown;
  sync_claimed_at?: Date | null;
  synced_at?: Date | null;
}

/** What connecting writes: the account and its tokens, never the sync's own state. */
export type SavedConnection = Omit<
  ConnectionRow,
  | 'id'
  | 'created_at'
  | 'refreshed_at'
  | 'sync_cursor'
  | 'sync_status'
  | 'sync_error'
  | 'sync_summary'
  | 'sync_claimed_at'
  | 'synced_at'
>;

export interface StateRow {
  id: string;
  user_id: string;
  session_id: string | null;
  provider: string;
  sealed_verifier: string;
  return_to: string | null;
  chat_id: string | null;
  project_id: string | null;
  expires_at: Date;
}

export type SourceStatus = 'reading' | 'ready' | 'failed';
export interface Skipped {
  path: string;
  reason: string;
}
export interface Changes {
  added: number;
  changed: number;
  removed: number;
}

export interface SourceRow {
  id: string;
  chat_id: string | null;
  project_id: string | null;
  provider: string;
  connection_id: string | null;
  added_by: string;
  adder_name: string | null;
  kind: string;
  title: string;
  target: LinkTarget;
  revision: string | null;
  status: SourceStatus;
  error: string | null;
  files_total: number;
  files_done: number;
  changes: Changes | null;
  skipped: Skipped[];
  claimed_at: Date | null;
  read_at: Date | null;
  created_at: Date;
}

export interface FileRow {
  id: string;
  source_id: string;
  path: string;
  external_id: string;
  revision: string;
  kind: FileKind;
  language: string | null;
  size: number;
  version: number;
  current: boolean;
  line_count: number | null;
  pdf_id: string | null;
  s3_key: string | null;
  total_pages: number | null;
  created_at: Date;
}

export interface NewPassage {
  index: number;
  lineStart: number;
  lineEnd: number;
  page: number | null;
  text: string;
  words: number;
}

export interface NewFile {
  source_id: string;
  path: string;
  external_id: string;
  revision: string;
  kind: FileKind;
  language: string | null;
  size: number;
  version: number;
  text: string | null;
  line_count: number | null;
  pdf_id: string | null;
  s3_key: string | null;
  total_pages: number | null;
}

export type SourcePatch = Partial<
  Pick<
    SourceRow,
    | 'status'
    | 'error'
    | 'revision'
    | 'files_total'
    | 'files_done'
    | 'changes'
    | 'skipped'
    | 'claimed_at'
    | 'read_at'
    | 'title'
  >
>;

export interface ConnectionsStore {
  connection(userId: string, provider: string): Promise<ConnectionRow | null>;
  connectionById(id: string): Promise<ConnectionRow | null>;
  connectionsOf(userId: string): Promise<ConnectionRow[]>;
  /** One account per provider for each person: a second connect replaces the first. */
  saveConnection(row: SavedConnection): Promise<ConnectionRow>;
  updateConnection(
    id: string,
    patch: Partial<
      Pick<
        ConnectionRow,
        | 'sealed_access'
        | 'sealed_refresh'
        | 'access_expires_at'
        | 'refresh_expires_at'
        | 'status'
        | 'last_error'
        | 'refreshed_at'
      >
    >,
  ): Promise<void>;
  /** Deletes the account; what it linked stays, without a connection. Returns how many links stay. */
  deleteConnection(id: string): Promise<number>;
  /** Gives the links a person added from a provider back a connection after they connect again. */
  reattachSources(
    userId: string,
    provider: string,
    connectionId: string,
  ): Promise<void>;

  putState(row: StateRow): Promise<void>;
  /** Removes the state and returns it, in one step, so a state finishes one round trip and never a second. */
  takeState(id: string): Promise<StateRow | null>;
  sweepStates(now: Date): Promise<void>;

  createSource(data: {
    chat_id: string | null;
    project_id: string | null;
    provider: ProviderId;
    connection_id: string;
    added_by: string;
    kind: string;
    title: string;
    target: LinkTarget;
  }): Promise<SourceRow>;
  source(id: string): Promise<SourceRow | null>;
  sourcesOf(
    owner: { chatId: string } | { projectId: string },
  ): Promise<SourceRow[]>;
  updateSource(id: string, patch: SourcePatch): Promise<void>;
  /** Takes the lease on a read when no other read holds it (none, or one older than `staleBefore`); true when this one may read. */
  claimSource(id: string, staleBefore: Date, now: Date): Promise<boolean>;
  /** Deletes the link with its files and passages; returns the bucket keys its files held. */
  deleteSource(id: string): Promise<string[]>;

  currentFiles(sourceId: string): Promise<FileRow[]>;
  /** How many current files each of these links has. */
  fileCounts(sourceIds: string[]): Promise<Map<string, number>>;
  file(id: string): Promise<(FileRow & { text: string | null }) | null>;
  /** The current version of the same file in the same link, when this row is not it. */
  currentVersionOf(file: FileRow): Promise<FileRow | null>;
  addFile(file: NewFile, passages: NewPassage[]): Promise<FileRow>;
  /** Takes a file out of use: kept without its passages while a message cites it (so the citation still opens what it quoted), deleted otherwise. Returns the bucket key to remove when the row went. */
  retireFile(id: string): Promise<string | null>;
}

const SOURCE_INCLUDE = {
  adder: { select: { full_name: true, username: true } },
} as const;

type SourceRecord = Prisma.LinkedSourceGetPayload<{
  include: typeof SOURCE_INCLUDE;
}>;

const toSource = (row: SourceRecord): SourceRow => ({
  id: row.id,
  chat_id: row.chat_id,
  project_id: row.project_id,
  provider: row.provider,
  connection_id: row.connection_id,
  added_by: row.added_by,
  adder_name: row.adder.full_name || row.adder.username || null,
  kind: row.kind,
  title: row.title,
  target: row.target as unknown as LinkTarget,
  revision: row.revision,
  status: row.status as SourceStatus,
  error: row.error,
  files_total: row.files_total,
  files_done: row.files_done,
  changes: (row.changes as unknown as Changes | null) ?? null,
  skipped: (row.skipped as unknown as Skipped[] | null) ?? [],
  claimed_at: row.claimed_at,
  read_at: row.read_at,
  created_at: row.created_at,
});

const FILE_SELECT = {
  id: true,
  source_id: true,
  path: true,
  external_id: true,
  revision: true,
  kind: true,
  language: true,
  size: true,
  version: true,
  current: true,
  line_count: true,
  pdf_id: true,
  s3_key: true,
  total_pages: true,
  created_at: true,
} as const;

const asFile = <T extends { kind: string }>(row: T) =>
  row as T & { kind: FileKind };

/** Rows written per insert. */
const BATCH = 500;

export class PrismaConnectionsStore implements ConnectionsStore {
  constructor(private readonly prisma: PrismaService) {}

  connection(userId: string, provider: string) {
    return this.prisma.connection.findUnique({
      where: { user_id_provider: { user_id: userId, provider } },
    });
  }
  connectionById(id: string) {
    return this.prisma.connection.findUnique({ where: { id } });
  }
  connectionsOf(userId: string) {
    return this.prisma.connection.findMany({ where: { user_id: userId } });
  }
  saveConnection(row: SavedConnection) {
    const key = { user_id: row.user_id, provider: row.provider };
    return this.prisma.connection.upsert({
      where: { user_id_provider: key },
      create: row,
      update: { ...row, refreshed_at: null },
    });
  }
  async updateConnection(
    id: string,
    patch: Parameters<ConnectionsStore['updateConnection']>[1],
  ) {
    await this.prisma.connection.updateMany({ where: { id }, data: patch });
  }
  async deleteConnection(id: string) {
    const kept = await this.prisma.linkedSource.count({
      where: { connection_id: id },
    });
    await this.prisma.connection.deleteMany({ where: { id } });
    return kept;
  }
  async reattachSources(
    userId: string,
    provider: string,
    connectionId: string,
  ) {
    await this.prisma.linkedSource.updateMany({
      where: { added_by: userId, provider, connection_id: null },
      data: { connection_id: connectionId },
    });
  }

  async putState(row: StateRow) {
    await this.prisma.connectionState.create({ data: row });
  }
  async takeState(id: string) {
    // One statement removes and returns it, so two requests with the same state cannot both get it.
    const rows = await this.prisma.$queryRaw<StateRow[]>`
      DELETE FROM connection_states WHERE id = ${id}
      RETURNING id, user_id, session_id, provider, sealed_verifier, return_to, chat_id, project_id, expires_at`;
    return rows[0] ?? null;
  }
  async sweepStates(now: Date) {
    await this.prisma.connectionState.deleteMany({
      where: { expires_at: { lt: now } },
    });
  }

  async createSource(data: Parameters<ConnectionsStore['createSource']>[0]) {
    const row = await this.prisma.linkedSource.create({
      data: {
        ...data,
        target: data.target,
        claimed_at: null,
      },
      include: SOURCE_INCLUDE,
    });
    return toSource(row);
  }
  async source(id: string) {
    const row = await this.prisma.linkedSource.findUnique({
      where: { id },
      include: SOURCE_INCLUDE,
    });
    return row ? toSource(row) : null;
  }
  async sourcesOf(owner: { chatId: string } | { projectId: string }) {
    const rows = await this.prisma.linkedSource.findMany({
      where:
        'chatId' in owner
          ? { chat_id: owner.chatId }
          : { project_id: owner.projectId },
      orderBy: { created_at: 'asc' },
      include: SOURCE_INCLUDE,
    });
    return rows.map(toSource);
  }
  async updateSource(id: string, patch: SourcePatch) {
    const { changes, skipped, ...rest } = patch;
    await this.prisma.linkedSource.updateMany({
      where: { id },
      data: {
        ...rest,
        ...(changes !== undefined
          ? { changes: (changes ?? {}) as unknown as Prisma.InputJsonValue }
          : {}),
        ...(skipped !== undefined
          ? { skipped: skipped as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
  }
  async claimSource(id: string, staleBefore: Date, now: Date) {
    const { count } = await this.prisma.linkedSource.updateMany({
      where: {
        id,
        OR: [{ claimed_at: null }, { claimed_at: { lt: staleBefore } }],
      },
      data: { claimed_at: now, status: 'reading', error: null },
    });
    return count > 0;
  }
  async deleteSource(id: string) {
    const files = await this.prisma.sourceFile.findMany({
      where: { source_id: id, s3_key: { not: null } },
      select: { s3_key: true },
    });
    await this.prisma.linkedSource.deleteMany({ where: { id } });
    return files.flatMap((file) => (file.s3_key ? [file.s3_key] : []));
  }

  async currentFiles(sourceId: string) {
    const rows = await this.prisma.sourceFile.findMany({
      where: { source_id: sourceId, current: true },
      orderBy: { path: 'asc' },
      select: FILE_SELECT,
    });
    return rows.map(asFile);
  }
  async fileCounts(sourceIds: string[]) {
    if (sourceIds.length === 0) return new Map<string, number>();
    const rows = await this.prisma.sourceFile.groupBy({
      by: ['source_id'],
      where: { source_id: { in: sourceIds }, current: true },
      _count: { _all: true },
    });
    return new Map(rows.map((row) => [row.source_id, row._count._all]));
  }
  async file(id: string) {
    const row = await this.prisma.sourceFile.findUnique({
      where: { id },
      select: { ...FILE_SELECT, text: true },
    });
    return row ? asFile(row) : null;
  }
  async currentVersionOf(file: FileRow) {
    if (file.current) return null;
    const row = await this.prisma.sourceFile.findFirst({
      where: {
        source_id: file.source_id,
        external_id: file.external_id,
        current: true,
      },
      select: FILE_SELECT,
    });
    return row ? asFile(row) : null;
  }
  async addFile(file: NewFile, passages: NewPassage[]) {
    const saved = await this.prisma.$transaction(
      async (tx) => {
        const row = await tx.sourceFile.create({
          data: file,
          select: FILE_SELECT,
        });
        for (let i = 0; i < passages.length; i += BATCH)
          await tx.sourcePassage.createMany({
            data: passages.slice(i, i + BATCH).map((p) => ({
              file_id: row.id,
              passage_index: p.index,
              line_start: p.lineStart,
              line_end: p.lineEnd,
              page: p.page,
              text: p.text,
              word_count: p.words,
            })),
          });
        return asFile(row);
      },
      { timeout: 60_000, maxWait: 20_000 },
    );
    // The embeddings worker starts on the new passages now rather than at its next sweep; with no worker this does nothing.
    if (passages.length) passagesWritten();
    return saved;
  }
  async retireFile(id: string) {
    const cited = await this.prisma.messageSource.count({
      where: { source_file_id: id },
    });
    if (cited > 0) {
      await this.prisma.$transaction([
        this.prisma.sourcePassage.deleteMany({ where: { file_id: id } }),
        this.prisma.sourceFile.updateMany({
          where: { id },
          data: { current: false },
        }),
      ]);
      return null;
    }
    const row = await this.prisma.sourceFile.findUnique({
      where: { id },
      select: { s3_key: true },
    });
    await this.prisma.sourceFile.deleteMany({ where: { id } });
    return row?.s3_key ?? null;
  }
}
