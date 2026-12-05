/**
 * What a chat or a project is linked to, and reading it. A link is a repository at a branch with a path filter, a folder, or chosen files, at a provider the person connected. Adding one needs the plan's `connections` entitlement and the right to write in the chat or the project; anyone who can read the chat or the project can see its links and open their files, and nobody else can, so a private repository stays private to where it was added. Nothing is ever written to a provider.
 *
 * Reading runs in the background, at most two links at a time, under a lease so two servers never read one link at once and a read lost to a restart is taken up again when the link is next listed. A read lists what the link holds now, leaves out what the path filter excludes, and for each file of a kind Axya reads: a PDF added in a chat goes through the upload pipeline (the bucket, then pdf-reading.service.ts), so it is a paper of that chat with the reader, highlights, and citations; a PDF linked to a project is kept in the bucket with its pages as passages here; Markdown, LaTeX, text, and code are kept as text, cut into passages that carry their line numbers (source-files.ts). Sizes and counts follow the adder's plan: a PDF no larger than the plan uploads, at most as many files from one link as the plan uploads at once, and as many pages of a project's PDF as the plan reads; a text file is at most 1 MB. What is not read is listed with why.
 *
 * Refreshing reads the link again and compares each file's identity at the provider with what is kept. An unchanged file is left alone. A changed file becomes a new version and the old one goes out of use: it is deleted, unless a message cites it, in which case its text stays so the citation opens exactly what it quoted, and the viewer says a newer version exists. A changed PDF in a chat arrives as a new paper beside the old one. Nothing is replaced under a citation. `changes` on the link says what the last refresh found.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LiveEvents } from '../yjs/live-events.service';
import { NotificationStream } from '../notifications/notification-stream.service';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import { PlanLimitsService } from '../common/plan-limits.service';
import { sizeInWords, uploadLimit } from '../common/plan-limits';
import {
  buildStorageKey,
  StorageFolder,
} from '../common/config/storage.config';
import { assertChatAccess } from '../common/access/chat-access';
import { assertProjectAccess } from '../common/access/project-access';
import { StorageService } from '../modules/storage/storage.service';
import { PDFService } from '../modules/pdf/pdf.service';
import { readPdfText } from '../modules/pdf/pdf-text';
import { chunkPages } from '../ai/retrieval';
import {
  PROVIDERS,
  isProviderId,
  type LinkKind,
  type ProviderId,
} from './connection-providers';
import { ProviderError } from './oauth';
import { ConnectionsService, failureOf } from './connections.service';
import {
  PrismaConnectionsStore,
  type Changes,
  type ConnectionsStore,
  type FileRow,
  type NewPassage,
  type Skipped,
  type SourceRow,
} from './connections.store';
import {
  chunkLines,
  classifyPath,
  decodeText,
  filesTitle,
  pathMatcher,
  parsePaths,
  TEXT_MAX_BYTES,
  type Classified,
} from './source-files';
import type {
  LinkTarget,
  ProviderAdapter,
  RemoteFile,
} from './providers/provider';

export const SOURCE_NOT_FOUND =
  'That source does not exist, or you do not have access to it.';
export const FILE_NOT_FOUND =
  'That file does not exist, or you do not have access to it.';

/** A read's lease older than this is taken as lost (a restart) and may be claimed again. */
export const STALE_READ_MS = 10 * 60_000;
const CONCURRENT_READS = 2;
/** A read that takes at least this long tells whoever asked for it when it ends, unless they have its chat open. */
export const LONG_READ_MS = 20_000;
/** A chat or a project holds at most this many links. */
export const MAX_LINKS = 20;
/** At most this many files that were not read are kept with their reasons. */
const MAX_SKIPPED = 500;
/** A preview shows at most this many files. */
const PREVIEW_FILES = 500;

type Owner = { chat_id: string | null; project_id: string | null };

export interface AddLinkInput {
  chat_id?: string | null;
  project_id?: string | null;
  provider: string;
  kind: string;
  repository?: string;
  branch?: string;
  paths?: string;
  folder?: string;
  name?: string;
  files?: Array<{ id: string; name?: string }>;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** A read that stops with a sentence for the person. */
class ReadFailure extends Error {}

@Injectable()
export class LinkedSourcesService {
  private readonly logger = new Logger(LinkedSourcesService.name);
  store: ConnectionsStore;
  /** Checks the person may read, or write in, the chat or the project; replaced in tests. */
  access: (
    userId: string,
    owner: Owner,
    action: 'read' | 'write',
  ) => Promise<void>;
  now: () => Date = () => new Date();
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Who asked for each read now running or queued here: the person told when a long one ends. */
  private readonly askedBy = new Map<string, string>();
  /** When each link's progress was last told, so a read of many small files is told a few times a second at most. */
  private readonly toldAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanLimitsService,
    private readonly connections: ConnectionsService,
    @Optional() private readonly storage?: StorageService,
    @Optional() private readonly pdfs?: PDFService,
    /** A chat's links are told to everyone with the chat open (yjs/live-events.service.ts). */
    @Optional() private readonly live?: LiveEvents,
    /** A project's links are told to its members on their notification streams: a project has no live connection of its own. */
    @Optional() private readonly stream?: NotificationStream,
    /** Tells whoever asked for a long read that it ended, when they are elsewhere. */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    this.store = new PrismaConnectionsStore(prisma);
    this.access = async (userId, owner, action) => {
      if (owner.chat_id)
        await assertChatAccess(this.prisma, userId, owner.chat_id, action);
      else if (owner.project_id)
        await assertProjectAccess(
          this.prisma,
          userId,
          owner.project_id,
          action,
        );
      else throw new NotFoundException(SOURCE_NOT_FOUND);
    };
  }

  /* ---------- Choosing ---------- */

  private async adapterFor(userId: string, provider: string) {
    if (!isProviderId(provider)) throw new NotFoundException();
    await this.plans.assertEntitled(userId, 'connections');
    const connection = await this.connections.active(userId, provider);
    const adapter = this.connections.adapter(provider);
    if (!adapter) throw new NotFoundException();
    return { provider, connection, adapter };
  }

  /** Runs a call to a provider for a request, turning its failure into a 502 with our own sentence. */
  private async ask<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new BadRequestException({
        statusCode: 400,
        code: error.kind === 'refused' ? 'reconnect' : 'provider',
        message: error.message,
      });
    }
  }

  /** What there is to choose from: the repositories, or the entries of a folder. `manage_url` is where the person changes what Axya can see at the provider, when the provider has such a page. */
  async places(
    userId: string,
    providerId: string,
    kind: string,
    parent: string | null,
  ) {
    const { provider, connection, adapter } = await this.adapterFor(
      userId,
      providerId,
    );
    if (!PROVIDERS[provider].kinds.includes(kind as LinkKind))
      throw new BadRequestException(
        `${PROVIDERS[provider].name} has nothing of that kind to choose.`,
      );
    return this.ask(async () => {
      const token = await this.connections.accessToken(connection.id);
      const [entries, manage] = await Promise.all([
        adapter.places(token, kind as LinkKind, parent),
        parent === null && adapter.manageUrl
          ? adapter.manageUrl(token)
          : Promise.resolve(null),
      ]);
      return {
        entries: entries.map((entry) => ({
          ...entry,
          // A file's kind as it would be read, so the picker can say which are not.
          readable:
            entry.kind !== 'file' || classifyPath(entry.name).kind !== null,
        })),
        manage_url: manage,
      };
    });
  }

  async branches(userId: string, providerId: string, repository: string) {
    const { connection, adapter } = await this.adapterFor(userId, providerId);
    if (!adapter.branches)
      throw new BadRequestException('That provider has no branches.');
    return this.ask(async () =>
      adapter.branches!(
        await this.connections.accessToken(connection.id),
        repository,
      ),
    );
  }

  /** What a link would read, before it is added: every file the path filter keeps, with its kind or why it is not read, and the plan's count. Nothing is downloaded. */
  async preview(userId: string, providerId: string, input: AddLinkInput) {
    const { provider, connection, adapter } = await this.adapterFor(
      userId,
      providerId,
    );
    const target = this.targetOf(provider, input);
    const limits = await this.limits(userId);
    return this.ask(async () => {
      const listing = await adapter.list(
        await this.connections.accessToken(connection.id),
        target,
      );
      const sorted = this.sort(listing.files, target, limits);
      return {
        total: sorted.wanted.length + sorted.skipped.length,
        readable: sorted.wanted.length,
        limit: limits.files,
        plan_name: limits.plan,
        truncated: listing.truncated,
        files: [
          ...sorted.wanted.map((entry) => ({
            path: entry.file.path,
            size: entry.file.size,
            kind: entry.kind,
            reason: null as string | null,
          })),
          ...sorted.skipped.map((entry) => ({
            path: entry.path,
            size: null as number | null,
            kind: null,
            reason: entry.reason,
          })),
        ].slice(0, PREVIEW_FILES),
      };
    });
  }

  /* ---------- Linking ---------- */

  /** Checks a link's target and gives it the shape that is stored. */
  private targetOf(provider: ProviderId, input: AddLinkInput): LinkTarget {
    const kinds = PROVIDERS[provider].kinds;
    const text = (value: unknown, max: number) =>
      typeof value === 'string' ? value.trim().slice(0, max) : '';
    if (input.kind === 'repository' && kinds.includes('repository')) {
      const repository = text(input.repository, 200);
      const branch = text(input.branch, 200);
      if (!repository || !branch)
        throw new BadRequestException('Choose a repository and a branch.');
      return {
        kind: 'repository',
        repository,
        branch,
        paths: parsePaths(text(input.paths, 2_000)).join(', '),
      };
    }
    if (input.kind === 'folder' && kinds.includes('folder')) {
      const folder = text(input.folder, 300);
      if (!folder) throw new BadRequestException('Choose a folder.');
      return {
        kind: 'folder',
        folder,
        name: text(input.name, 200) || 'Folder',
      };
    }
    if (input.kind === 'files' && kinds.includes('files')) {
      const seen = new Set<string>();
      const files = (input.files ?? []).flatMap((file) => {
        const id = text(file?.id, 300);
        if (!id || seen.has(id)) return [];
        seen.add(id);
        return [{ id, name: text(file?.name, 300) }];
      });
      if (files.length === 0)
        throw new BadRequestException('Choose at least one file.');
      return { kind: 'files', files: files.slice(0, 200) };
    }
    throw new BadRequestException(
      `${PROVIDERS[provider].name} cannot be linked that way.`,
    );
  }

  private titleOf(provider: ProviderId, target: LinkTarget): string {
    if (target.kind === 'repository') return target.repository;
    if (target.kind === 'folder') return target.name;
    const names = target.files.map((file) => file.name).filter(Boolean);
    return names.length === target.files.length
      ? filesTitle(names)
      : `${PROVIDERS[provider].name} files`;
  }

  /** Links a chat or a project to a place at a provider and starts reading it. */
  async add(userId: string, input: AddLinkInput) {
    const owner: Owner = input.chat_id
      ? { chat_id: input.chat_id, project_id: null }
      : { chat_id: null, project_id: input.project_id ?? null };
    if (!owner.chat_id && !owner.project_id)
      throw new BadRequestException('Say which chat or project to add it to.');
    await this.access(userId, owner, 'write');
    const { provider, connection } = await this.adapterFor(
      userId,
      input.provider,
    );
    const target = this.targetOf(provider, input);
    const existing = await this.store.sourcesOf(
      owner.chat_id
        ? { chatId: owner.chat_id }
        : { projectId: owner.project_id! },
    );
    if (existing.length >= MAX_LINKS)
      throw new BadRequestException(
        `There are already ${MAX_LINKS} sources here. Remove one to add another.`,
      );
    if (
      target.kind !== 'files' &&
      existing.some(
        (row) =>
          row.provider === provider &&
          JSON.stringify(row.target) === JSON.stringify(target),
      )
    )
      throw new ConflictException(
        'That is already linked here. Refresh it instead.',
      );
    const row = await this.store.createSource({
      ...owner,
      provider,
      connection_id: connection.id,
      added_by: userId,
      kind: target.kind,
      title: this.titleOf(provider, target),
      target,
    });
    this.schedule(row.id, userId);
    return this.view(row, 0);
  }

  /** `{ sources, can_edit }` for a chat or a project, oldest first. */
  async list(userId: string, owner: Owner) {
    await this.access(userId, owner, 'read');
    const rows = await this.store.sourcesOf(
      owner.chat_id
        ? { chatId: owner.chat_id }
        : { projectId: owner.project_id! },
    );
    this.resumeIfLost(rows);
    const counts = await this.store.fileCounts(rows.map((row) => row.id));
    const canEdit = await this.access(userId, owner, 'write').then(
      () => true,
      (error) => {
        if (error instanceof ForbiddenException) return false;
        throw error;
      },
    );
    return {
      sources: rows.map((row) => this.view(row, counts.get(row.id) ?? 0)),
      can_edit: canEdit,
    };
  }

  /** The link, after checking the person may do `action` where it lives; a link they cannot see is a 404 that says nothing else. */
  private async visible(
    userId: string,
    id: string,
    action: 'read' | 'write',
  ): Promise<SourceRow> {
    const row = await this.store.source(id);
    if (!row) throw new NotFoundException(SOURCE_NOT_FOUND);
    try {
      await this.access(userId, row, action);
    } catch (error) {
      if (error instanceof NotFoundException)
        throw new NotFoundException(SOURCE_NOT_FOUND);
      throw error;
    }
    return row;
  }

  /** Reads the link again. Whoever can write where it lives may ask; the read uses the account of the person who linked it, and reaches nothing the link does not already name. */
  async refresh(userId: string, id: string) {
    const row = await this.visible(userId, id, 'write');
    if (!row.connection_id)
      throw new ConflictException({
        statusCode: 409,
        code: 'disconnected',
        message: `${PROVIDERS[row.provider as ProviderId]?.name ?? 'The account'} was disconnected, so this is a copy and cannot be refreshed.`,
      });
    this.schedule(row.id, userId);
    return this.view(
      { ...row, status: 'reading', error: null },
      (await this.store.fileCounts([row.id])).get(row.id) ?? 0,
    );
  }

  /** Removes the link and what was read through it. Papers it brought into a chat stay, as the chat's own. */
  async remove(userId: string, id: string) {
    const row = await this.visible(userId, id, 'write');
    const keys = await this.store.deleteSource(row.id);
    void this.tell(row, { type: 'source.removed', source_id: row.id });
    for (const key of keys)
      await this.storage
        ?.removeObject(key)
        .catch((error: unknown) =>
          this.logger.warn(
            `A linked file's object could not be removed: ${(error as Error)?.name}`,
          ),
        );
  }

  /** The files a link holds now, by path, and what it did not read. */
  async files(userId: string, id: string) {
    const row = await this.visible(userId, id, 'read');
    const files = await this.store.currentFiles(row.id);
    return {
      files: files.map((file) => this.fileView(file, row)),
      skipped: row.skipped,
    };
  }

  /** One file as the viewer shows it: its text with what it is, or for a project's PDF a signed address, or for a chat's paper the id the reader opens. `newer_id` is set on a version that has been replaced. */
  async file(userId: string, fileId: string) {
    const file = await this.store.file(fileId);
    if (!file) throw new NotFoundException(FILE_NOT_FOUND);
    const row = await this.store.source(file.source_id);
    if (!row) throw new NotFoundException(FILE_NOT_FOUND);
    try {
      await this.access(userId, row, 'read');
    } catch (error) {
      if (error instanceof NotFoundException)
        throw new NotFoundException(FILE_NOT_FOUND);
      throw error;
    }
    const newer = await this.store.currentVersionOf(file);
    return {
      ...this.fileView(file, row),
      source_title: row.title,
      newer_id: newer?.id ?? null,
      text: file.text,
      url:
        file.s3_key && this.storage
          ? await this.storage.generatePresignedViewUrl(file.s3_key, 3600)
          : null,
    };
  }

  private fileView(file: FileRow, row: SourceRow) {
    return {
      id: file.id,
      source_id: file.source_id,
      provider: row.provider,
      provider_name:
        PROVIDERS[row.provider as ProviderId]?.name ?? row.provider,
      chat_id: row.chat_id,
      project_id: row.project_id,
      path: file.path,
      kind: file.kind,
      language: file.language,
      size: file.size,
      version: file.version,
      current: file.current,
      lines: file.line_count,
      pages: file.total_pages,
      pdf_id: file.pdf_id,
    };
  }

  private view(row: SourceRow, files: number) {
    const target = row.target;
    return {
      id: row.id,
      chat_id: row.chat_id,
      project_id: row.project_id,
      provider: row.provider,
      provider_name:
        PROVIDERS[row.provider as ProviderId]?.name ?? row.provider,
      kind: row.kind,
      title: row.title,
      /** For a repository, its branch and path filter. */
      branch: target.kind === 'repository' ? target.branch : null,
      paths: target.kind === 'repository' ? target.paths || null : null,
      status: row.status,
      error: row.error,
      files,
      files_total: row.files_total,
      files_done: row.files_done,
      skipped: row.skipped.length,
      changes: row.changes,
      /** False once the account that linked it was disconnected: a copy, which cannot be refreshed. */
      connected: row.connection_id !== null,
      added_by: { id: row.added_by, name: row.adder_name },
      read_at: row.read_at,
      created_at: row.created_at,
    };
  }

  /* ---------- Reading ---------- */

  private async limits(userId: string) {
    const allowance = await this.plans.allowance(userId);
    return {
      plan: allowance.name,
      files: uploadLimit(allowance.limits, 'files_per_upload').limit,
      bytes: uploadLimit(allowance.limits, 'upload_bytes').limit,
      pages: uploadLimit(allowance.limits, 'upload_pages').limit,
    };
  }

  /** What of a listing is read, by path, and what is not with why. A file the path filter leaves out is not part of the link at all. */
  private sort(
    files: RemoteFile[],
    target: LinkTarget,
    limits: { plan: string; files: number; bytes: number },
  ) {
    const matches =
      target.kind === 'repository' ? pathMatcher(target.paths) : () => true;
    const wanted: Array<{ file: RemoteFile } & Classified> = [];
    const skipped: Skipped[] = [];
    let over = 0;
    for (const file of [...files].sort((a, b) =>
      a.path.localeCompare(b.path),
    )) {
      if (!matches(file.path)) continue;
      const kind = classifyPath(file.path);
      if (!kind.kind) skipped.push({ path: file.path, reason: kind.reason! });
      else if (kind.kind === 'pdf' && file.size > limits.bytes)
        skipped.push({
          path: file.path,
          reason: `Larger than the ${sizeInWords(limits.bytes)} ${limits.plan} reads`,
        });
      else if (kind.kind !== 'pdf' && file.size > TEXT_MAX_BYTES)
        skipped.push({ path: file.path, reason: 'Larger than 1 MB of text' });
      else if (wanted.length >= limits.files) {
        over += 1;
        skipped.push({
          path: file.path,
          reason: `Over the ${limits.files} files ${limits.plan} reads from one source`,
        });
      } else wanted.push({ file, ...kind });
    }
    return { wanted, skipped: skipped.slice(0, MAX_SKIPPED), over };
  }

  /** Starts a read in the background and returns at once; a link another read holds is left to it. `by` is who asked, told when a long read ends. */
  schedule(id: string, by?: string): void {
    if (by) this.askedBy.set(id, by);
    if (this.inFlight.has(id)) return;
    const run = this.claim(id)
      .then((claimed) =>
        claimed ? this.limited(() => this.read(id)) : undefined,
      )
      .catch((error: unknown) =>
        this.logger.error(
          `Reading a linked source failed unexpectedly: ${(error as Error)?.name}`,
        ),
      )
      .finally(() => {
        this.inFlight.delete(id);
        this.askedBy.delete(id);
        this.toldAt.delete(id);
      });
    this.inFlight.set(id, run);
  }

  /** Sends an event about a link to whoever can see it: everyone with its chat open, or every member of its project on their notification streams. */
  private async tell(
    row: Pick<SourceRow, 'chat_id' | 'project_id'>,
    event: { type: string } & Record<string, unknown>,
  ): Promise<void> {
    const owned = {
      ...event,
      chat_id: row.chat_id,
      project_id: row.project_id,
    };
    try {
      if (row.chat_id) {
        this.live?.chat(row.chat_id, owned);
        return;
      }
      if (!row.project_id || !this.stream) return;
      const project = await this.prisma.project.findFirst({
        where: { id: row.project_id, deleted_at: null },
        select: {
          created_by: true,
          members: { where: { status: 'active' }, select: { user_id: true } },
        },
      });
      if (!project) return;
      const people = new Set([
        project.created_by,
        ...project.members.map((member) => member.user_id),
      ]);
      for (const person of people) this.stream.publish(person, owned);
    } catch (error) {
      this.logger.warn(
        `A linked source's change was not told: ${(error as Error)?.name ?? 'error'}`,
      );
    }
  }

  /** Tells everyone who can see the link how it stands now (`source.changed` with the link as the list shows it). Progress is told at most every 750 ms; a change of state always. */
  private async announce(id: string, always = false): Promise<void> {
    if (!this.live && !this.stream) return;
    const now = Date.now();
    if (!always && now - (this.toldAt.get(id) ?? 0) < 750) return;
    this.toldAt.set(id, now);
    const row = await this.store.source(id).catch(() => null);
    if (!row) return;
    const files =
      (await this.store.fileCounts([id]).catch(() => null))?.get(id) ?? 0;
    await this.tell(row, {
      type: 'source.changed',
      source: this.view(row, files),
    });
  }

  /** Resolves when the read of this link running on this server ends (at once when none is). */
  async settled(id: string): Promise<void> {
    await this.inFlight.get(id);
  }

  private resumeIfLost(rows: SourceRow[]): void {
    const stale = this.now().getTime() - STALE_READ_MS;
    for (const row of rows)
      if (
        row.status === 'reading' &&
        !this.inFlight.has(row.id) &&
        (!row.claimed_at || row.claimed_at.getTime() < stale)
      )
        this.schedule(row.id);
  }

  private async claim(id: string): Promise<boolean> {
    const now = this.now();
    return this.store.claimSource(
      id,
      new Date(now.getTime() - STALE_READ_MS),
      now,
    );
  }

  private limited(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      const start = () => {
        this.running += 1;
        task()
          .catch(() => undefined)
          .finally(() => {
            this.running -= 1;
            this.queue.shift()?.();
            resolve();
          });
      };
      if (this.running < CONCURRENT_READS) start();
      else this.queue.push(start);
    });
  }

  private async read(id: string): Promise<void> {
    const row = await this.store.source(id);
    if (!row) return;
    const started = this.now().getTime();
    const asker = this.askedBy.get(id) ?? row.added_by;
    void this.announce(id, true);
    const name = PROVIDERS[row.provider as ProviderId]?.name ?? 'The provider';
    try {
      if (!row.connection_id)
        throw new ReadFailure(
          `${name} was disconnected, so this is a copy and cannot be refreshed.`,
        );
      const adapter = isProviderId(row.provider)
        ? this.connections.adapter(row.provider)
        : null;
      if (!adapter)
        throw new ReadFailure(`${name} is not set up on this server.`);
      const token = await this.connections.accessToken(row.connection_id);
      const limits = await this.limits(row.added_by);
      const listing = await adapter.list(token, row.target);
      const { wanted, skipped } = this.sort(listing.files, row.target, limits);
      if (listing.truncated)
        skipped.unshift({
          path: row.title,
          reason: `${name} listed only part of it`,
        });
      const kept = new Map(
        (await this.store.currentFiles(id)).map((file) => [
          file.external_id,
          file,
        ]),
      );
      const changes: Changes = { added: 0, changed: 0, removed: 0 };
      await this.store.updateSource(id, {
        files_total: wanted.length,
        files_done: 0,
        // A link made of picked files is named after them once their names are known.
        ...(row.target.kind === 'files' && wanted.length + skipped.length > 0
          ? {
              title: filesTitle(
                [
                  ...wanted.map((w) => w.file.path),
                  ...skipped.map((s) => s.path),
                ]
                  .map(nameOf)
                  .sort((a, b) => a.localeCompare(b)),
              ),
            }
          : {}),
      });
      void this.announce(id, true);
      let done = 0;
      for (const entry of wanted) {
        const before = kept.get(entry.file.id);
        kept.delete(entry.file.id);
        const same =
          before &&
          before.revision === entry.file.revision &&
          before.path === entry.file.path;
        if (!same) {
          const refusal = await this.keep(
            row,
            adapter,
            token,
            entry,
            (before?.version ?? 0) + 1,
            limits,
          );
          if (refusal) skipped.push({ path: entry.file.path, reason: refusal });
          else if (before) {
            await this.retire(before);
            changes.changed += 1;
          } else changes.added += 1;
        }
        done += 1;
        await this.store.updateSource(id, {
          files_done: done,
          claimed_at: this.now(),
        });
        void this.announce(id);
      }
      // What is left was kept before and is not in the link now: removed at the provider, or left out by a narrower filter.
      for (const gone of kept.values()) {
        await this.retire(gone);
        changes.removed += 1;
      }
      await this.store.updateSource(id, {
        status: 'ready',
        error: null,
        revision: listing.revision,
        // The first read has nothing to compare with.
        changes: row.read_at ? changes : null,
        skipped: skipped.slice(0, MAX_SKIPPED),
        files_done: wanted.length,
        read_at: this.now(),
        claimed_at: null,
      });
      await this.announce(id, true);
      if (this.now().getTime() - started >= LONG_READ_MS)
        void this.notify?.sourceRead({
          userId: asker,
          sourceId: id,
          chatId: row.chat_id,
          projectId: row.project_id,
          title: (await this.store.source(id))?.title ?? row.title,
          files: (await this.store.fileCounts([id])).get(id) ?? 0,
          ok: true,
        });
      const counted = changes.added + changes.changed;
      if (counted > 0)
        await this.plans
          .count(row.added_by, 'files_uploaded', counted, null)
          .catch(() => undefined);
    } catch (error) {
      const message =
        error instanceof ReadFailure
          ? error.message
          : error instanceof ProviderError
            ? error.message
            : 'This could not be read. Try again.';
      if (!(error instanceof ReadFailure) && !(error instanceof ProviderError))
        this.logger.error(
          `Reading linked source ${id} failed: ${(error as Error)?.name}`,
        );
      await this.store
        .updateSource(id, {
          status: 'failed',
          error: message,
          claimed_at: null,
        })
        .catch(() => undefined);
      await this.announce(id, true);
      if (this.now().getTime() - started >= LONG_READ_MS)
        void this.notify?.sourceRead({
          userId: asker,
          sourceId: id,
          chatId: row.chat_id,
          projectId: row.project_id,
          title: row.title,
          files: 0,
          ok: false,
          error: message,
        });
    }
  }

  private async retire(file: FileRow): Promise<void> {
    const key = await this.store.retireFile(file.id);
    if (key) await this.storage?.removeObject(key).catch(() => undefined);
  }

  /** Downloads one file and keeps it. Returns why it was not kept, in a few words, or null when it was. A provider that is down or refuses stops the whole read; a file that is gone or is not what its name says is only skipped. */
  private async keep(
    row: SourceRow,
    adapter: ProviderAdapter,
    token: string,
    entry: { file: RemoteFile } & Classified,
    version: number,
    limits: { bytes: number; pages: number },
  ): Promise<string | null> {
    const { file } = entry;
    const kind = entry.kind!;
    let bytes: Buffer;
    try {
      bytes = await adapter.download(
        token,
        row.target,
        file,
        kind === 'pdf' ? limits.bytes : TEXT_MAX_BYTES,
      );
    } catch (error) {
      const failure = failureOf(error);
      if (
        error instanceof ProviderError &&
        (error.status === 404 || error.status === 409)
      )
        return 'No longer there';
      if (failure.kind === 'malformed') return 'Larger than Axya reads';
      throw error;
    }
    const base = {
      source_id: row.id,
      path: file.path,
      external_id: file.id,
      revision: file.revision,
      kind,
      language: entry.language,
      size: bytes.length,
      version,
      text: null,
      line_count: null,
      pdf_id: null,
      s3_key: null,
      total_pages: null,
    };
    if (kind !== 'pdf') {
      const text = decodeText(bytes);
      if (text === null) return 'Not text';
      const passages: NewPassage[] = chunkLines(text).map((p) => ({
        ...p,
        page: null,
      }));
      await this.store.addFile(
        {
          ...base,
          text,
          line_count: text.replace(/\n$/, '').split('\n').length,
        },
        passages,
      );
      return null;
    }
    if (!this.storage) return 'PDFs cannot be stored on this server';
    const key = buildStorageKey(this.storage.getEnv(), {
      folder: StorageFolder.PDF,
      userId: row.added_by,
      ...(row.chat_id
        ? { chatId: row.chat_id }
        : { projectId: row.project_id! }),
      fileName: nameOf(file.path),
    });
    try {
      await this.storage.uploadFile(key, bytes, 'application/pdf');
    } catch {
      return 'Could not be stored';
    }
    if (row.chat_id) {
      // In a chat a PDF is a paper like an uploaded one: read by the same service, opened by the same reader.
      if (!this.pdfs) return 'PDFs cannot be read on this server';
      const pdf = await this.pdfs.createPDF({
        chatId: row.chat_id,
        fileName: nameOf(file.path),
        fileSize: bytes.length,
        s3Key: key,
        sourceType: row.provider as ProviderId,
        uploadedBy: row.added_by,
        bytes,
      });
      await this.store.addFile({ ...base, pdf_id: pdf.id }, []);
      return null;
    }
    try {
      const text = await readPdfText(bytes, {
        maxPages: limits.pages,
        partial: true,
      });
      await this.store.addFile(
        { ...base, s3_key: key, total_pages: text.totalPages },
        chunkPages(text.pages).map((chunk) => ({
          index: chunk.index,
          lineStart: 0,
          lineEnd: 0,
          page: chunk.page,
          text: chunk.text,
          words: chunk.words,
        })),
      );
      return null;
    } catch {
      await this.storage.removeObject(key).catch(() => undefined);
      return 'Could not be read as a PDF';
    }
  }
}
