/**
 * The trash: moving a project, a chat, a panel, a paper, or a recording into it, listing it, restoring from it, and deleting from it for good. What "in the trash" means for every other read is in common/access/trash.ts.
 *
 * The rules, each with its reason:
 * - Who sees an item: the person who moved it there and the thing's owner (a chat's or a project's owner; a panel's creator and its chat's owner; a paper's uploader and its chat's owner; a recording's, the same as a paper's), so the one who acted can undo it and the one it belongs to is never surprised. For a panel, a paper, or a recording they must still be able to write in its chat, since that is where it goes back. Other members simply lose it, as if it were deleted.
 * - Who restores: anyone who sees it. Who deletes it for good: the owner only, the same people who could delete it for good before the trash existed; someone else who moved it there can restore it but not erase it.
 * - A chat moved to the trash on its own leaves its project at once (its project is kept in `trashed_project_id`), so deleting the project for good never takes it. Restored, it goes back into that project when the project is still there and in use and the person may still add chats to it; otherwise it comes back as a personal chat, and the answer says so.
 * - A project moved to the trash takes its chats, members, invitations, library, and stars with it, all hidden and unchanged; restoring it brings every one of them back. Its members lose it while it is in the trash and get it back with it.
 * - Plan counts are not refunded: the month's messages and uploads were used when they were used. The one exception is a recording moved to the trash before any of it was transcribed: its count is given back, and taken again if it is restored and transcribed after all (modules/recordings). The storage a chat or a project holds counts only what is in use there.
 * - Stars stay on a trashed thing, hidden with it, so restoring brings the star back.
 * - After TRASH_DAYS days an item is deleted for good by the purge (trash-purge.service.ts); listing the trash also deletes for good what is past its time, as a backstop.
 * - Deleting for good deletes the rows, then removes the stored objects no other row points at (storage-cleanup.service.ts).
 */
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertChatAccess,
  assertPanelAccess,
  assertPdfAccess,
  assertRecordingAccess,
  chatAccessAllows,
  getChatAccess,
} from '../common/access/chat-access';
import {
  assertProjectAccess,
  getProjectAccess,
  projectRoleAllows,
} from '../common/access/project-access';
import {
  LIVE_CHAT,
  LIVE_PANEL,
  TRASH_DAYS,
  daysLeft,
  purgeAt,
  purgeCutoff,
} from '../common/access/trash';
import { LiveEvents, type Actor } from '../yjs/live-events.service';
import { LiveDocsService } from '../yjs/live-docs.service';
import { MAX_PANELS_PER_CHAT } from '../panels/panels.service';
import { panelKind } from '../panels/panel-content';
import {
  StorageCleanupService,
  type DeletionScope,
  type RemovalReport,
} from './storage-cleanup.service';

export const TRASH_KINDS = [
  'chat',
  'project',
  'panel',
  'paper',
  'recording',
] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export const TRASH_ITEM_NOT_FOUND = 'That item is not in your trash.';
const EXPIRED = `That item was in the trash for more than ${TRASH_DAYS} days and has been deleted for good.`;

const PERSON = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

type PersonRow = {
  id: string;
  username: string;
  full_name: string;
  avatar_url: string | null;
} | null;

export interface TrashPlace {
  kind: 'project' | 'chat' | 'personal';
  id: string | null;
  /** Null when the place is gone or the person cannot see it. */
  title: string | null;
  /** Whether the item goes back there when restored now. */
  available: boolean;
  /** For a trashed chat's project: in use, in the trash (the person may restore it first), out of the person's reach, or deleted for good. */
  state?: 'in_use' | 'in_trash' | 'no_access' | 'gone';
}

export interface TrashEntry {
  kind: TrashKind;
  id: string;
  title: string;
  deleted_at: Date;
  purge_at: Date;
  days_left: number;
  deleted_by: PersonRow;
  owner: PersonRow;
  /** Where it was, and whether it goes back there. */
  place: TrashPlace;
  can_restore: boolean;
  can_delete_forever: boolean;
  /** Why Delete forever is not offered, as a sentence; null when it is. */
  delete_refusal: string | null;
  /** What goes with it: messages, papers, panels, recordings, and for a project its chats and members; a panel's kind; a paper's size; a recording's kind (audio or video) and length. */
  detail: {
    messages?: number;
    papers?: number;
    panels?: number;
    recordings?: number;
    recording_kind?: string;
    duration_ms?: number;
    chats?: number;
    members?: number;
    panel_kind?: string;
    file_size?: number;
  };
}

export interface RestoreResult {
  kind: TrashKind;
  id: string;
  title: string;
  restored_to: TrashPlace;
  /** True when it could not go back where it was. */
  moved: boolean;
  /** What happened, when it is not simply "back where it was". */
  message: string | null;
}

export interface MovedToTrash {
  kind: TrashKind;
  id: string;
  trashed: true;
  deleted_at: Date;
  purge_at: Date;
}

export type BulkResult =
  | ({ ok: true } & { kind: TrashKind; id: string } & Partial<RestoreResult>)
  | { ok: false; kind: TrashKind; id: string; status: number; message: string };

@Injectable()
export class TrashService {
  private readonly logger = new Logger(TrashService.name);
  now = () => new Date();
  /** Told when a recording enters or leaves the trash, so its plan count is given back when nothing of it was transcribed and its transcription goes on when it is restored (modules/recordings binds it). */
  static recordingHook: {
    trashed(recordingId: string): Promise<void>;
    restored(recordingId: string): void;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cleanup?: StorageCleanupService,
    @Optional() private readonly live?: LiveEvents,
    @Optional() private readonly liveDocs?: LiveDocsService,
  ) {}

  private async actor(userId: string): Promise<Actor> {
    const person = await this.prisma.user
      .findUnique({
        where: { id: userId },
        select: { full_name: true, username: true },
      })
      .catch(() => null);
    return {
      user_id: userId,
      name: person?.full_name || person?.username || 'Someone',
    };
  }

  private moved(kind: TrashKind, id: string, at: Date): MovedToTrash {
    return { kind, id, trashed: true, deleted_at: at, purge_at: purgeAt(at) };
  }

  /* ---------- Moving into the trash ---------- */

  /** Only the chat's owner may. The chat leaves its project while it is in the trash, and everyone connected to it is told and closed. */
  async moveChat(userId: string, chatId: string): Promise<MovedToTrash> {
    const access = await assertChatAccess(this.prisma, userId, chatId, 'own');
    const at = this.now();
    const { count } = await this.prisma.chat.updateMany({
      where: { id: chatId, deleted_at: null },
      data: {
        deleted_at: at,
        deleted_by: userId,
        trashed_project_id: access.projectId,
        project_id: null,
      },
    });
    if (count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    const by = await this.actor(userId);
    this.live?.chat(chatId, {
      type: 'chat.trashed',
      chat_id: chatId,
      by,
      purge_at: purgeAt(at),
    });
    this.live?.chatDeleted(chatId);
    return this.moved('chat', chatId, at);
  }

  /** Only the project's owner may. Its chats go with it; whoever has one open is told and closed. */
  async moveProject(userId: string, projectId: string): Promise<MovedToTrash> {
    await assertProjectAccess(this.prisma, userId, projectId, 'own');
    const at = this.now();
    const { count } = await this.prisma.project.updateMany({
      where: { id: projectId, deleted_at: null },
      data: { deleted_at: at, deleted_by: userId },
    });
    if (count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    const chats =
      (await this.prisma.chat.findMany({
        // The project's own chats as they were a moment ago: the project is trashed now, so LIVE_CHAT would find none.
        where: { project_id: projectId, deleted_at: null },
        select: { id: true },
      })) ?? [];
    const by = await this.actor(userId);
    for (const chat of chats)
      this.live?.chat(chat.id, {
        type: 'chat.trashed',
        chat_id: chat.id,
        project_id: projectId,
        by,
        purge_at: purgeAt(at),
      });
    // Checking again finds each chat gone and closes its connections with chat.deleted.
    this.live?.recheck({ projectId });
    return this.moved('project', projectId, at);
  }

  /** Anyone who may write in the chat may, as before the trash existed. */
  async movePanel(userId: string, panelId: string): Promise<MovedToTrash> {
    const { row } = await assertPanelAccess(
      this.prisma,
      userId,
      panelId,
      'write',
    );
    const at = this.now();
    await this.prisma.panel.update({
      where: { id: panelId },
      data: { is_active: false, deleted_at: at, deleted_by: userId },
    });
    this.live?.panel(row.chat_id, panelId, 'deleted', userId, {
      trash: 'moved',
      purge_at: purgeAt(at),
    });
    return this.moved('panel', panelId, at);
  }

  /** The paper's uploader or the chat's owner may. Its passages leave the assistant's reach at once. */
  async movePaper(userId: string, pdfId: string): Promise<MovedToTrash> {
    const { row, access } = await assertPdfAccess(
      this.prisma,
      userId,
      pdfId,
      'write',
    );
    if (row.uploaded_by !== userId && !access.isOwner)
      throw new ForbiddenException(
        "Only the person who added this paper or the chat's owner can move it to the trash.",
      );
    const at = this.now();
    await this.prisma.pDF.update({
      where: { id: pdfId },
      data: { is_active: false, deleted_at: at, deleted_by: userId },
    });
    this.live?.paper(row.chat_id, pdfId, 'deleted', userId, {
      trash: 'moved',
      purge_at: purgeAt(at),
    });
    return this.moved('paper', pdfId, at);
  }

  /** Whoever added the recording or the chat's owner may, as for a paper. Its transcript leaves the assistant's reach at once, and transcribing stops until it is restored. */
  async moveRecording(
    userId: string,
    recordingId: string,
  ): Promise<MovedToTrash> {
    const { row, access } = await assertRecordingAccess(
      this.prisma,
      userId,
      recordingId,
      'write',
    );
    if (row.created_by !== userId && !access.isOwner)
      throw new ForbiddenException(
        "Only the person who added this recording or the chat's owner can move it to the trash.",
      );
    const at = this.now();
    await this.prisma.recording.update({
      where: { id: recordingId },
      data: { deleted_at: at, deleted_by: userId },
    });
    await TrashService.recordingHook
      ?.trashed(recordingId)
      .catch(() => undefined);
    this.live?.recording(row.chat_id, recordingId, 'deleted', userId, {
      trash: 'moved',
      purge_at: purgeAt(at),
    });
    return this.moved('recording', recordingId, at);
  }

  /* ---------- Reading the trash ---------- */

  /** Everything in the person's trash, newest first. Items past their time are deleted for good first and left out. */
  async list(
    userId: string,
  ): Promise<{ items: TrashEntry[]; retention_days: number }> {
    const entries = await this.entries(userId);
    const now = this.now();
    const expired = entries.filter((entry) => entry.purge_at <= now);
    if (expired.length) {
      for (const entry of expired)
        await this.erase(entry.kind, entry.id, 'purge').catch(
          (error: unknown) =>
            this.logger.warn(
              `Could not delete an expired ${entry.kind} on reading the trash: ${(error as Error)?.name ?? 'error'}`,
            ),
        );
    }
    return {
      items: entries
        .filter((entry) => entry.purge_at > now)
        .sort((a, b) => b.deleted_at.getTime() - a.deleted_at.getTime()),
      retention_days: TRASH_DAYS,
    };
  }

  private async entries(userId: string): Promise<TrashEntry[]> {
    const now = this.now();
    const mine = (owner: string | null, deleter: string | null) =>
      owner === userId || deleter === userId;

    const [projects, chats, panels, papers, recordings] = await Promise.all([
      this.prisma.project.findMany({
        where: {
          deleted_at: { not: null },
          OR: [{ created_by: userId }, { deleted_by: userId }],
        },
        select: {
          id: true,
          title: true,
          created_by: true,
          deleted_at: true,
          deleted_by: true,
          creator: PERSON,
          deleter: PERSON,
          _count: { select: { chats: true, members: true } },
        },
      }),
      this.prisma.chat.findMany({
        where: {
          deleted_at: { not: null },
          OR: [{ created_by: userId }, { deleted_by: userId }],
        },
        select: {
          id: true,
          title: true,
          created_by: true,
          deleted_at: true,
          deleted_by: true,
          trashed_project_id: true,
          creator: PERSON,
          deleter: PERSON,
          _count: {
            select: {
              messages: { where: { deleted_at: null } },
              pdfs: true,
              panels: true,
              recordings: true,
            },
          },
        },
      }),
      // Panels and papers whose chat is in use: one in a trashed chat comes back with the chat and is listed there, not here.
      this.prisma.panel.findMany({
        where: {
          is_active: false,
          chat: LIVE_CHAT,
          OR: [
            { deleted_by: userId },
            { created_by: userId },
            { chat: { created_by: userId } },
          ],
        },
        select: {
          id: true,
          title: true,
          type: true,
          chat_id: true,
          created_by: true,
          deleted_at: true,
          deleted_by: true,
          last_modified_at: true,
          creator: PERSON,
          deleter: PERSON,
          chat: { select: { title: true, created_by: true } },
        },
      }),
      this.prisma.pDF.findMany({
        where: {
          is_active: false,
          chat: LIVE_CHAT,
          OR: [
            { deleted_by: userId },
            { uploaded_by: userId },
            { chat: { created_by: userId } },
          ],
        },
        select: {
          id: true,
          file_name: true,
          file_size: true,
          chat_id: true,
          uploaded_by: true,
          uploaded_at: true,
          deleted_at: true,
          deleted_by: true,
          uploader: PERSON,
          deleter: PERSON,
          chat: { select: { title: true, created_by: true } },
        },
      }),
      this.prisma.recording.findMany({
        where: {
          deleted_at: { not: null },
          chat: LIVE_CHAT,
          OR: [
            { deleted_by: userId },
            { created_by: userId },
            { chat: { created_by: userId } },
          ],
        },
        select: {
          id: true,
          title: true,
          kind: true,
          duration_ms: true,
          chat_id: true,
          created_by: true,
          deleted_at: true,
          deleted_by: true,
          creator: PERSON,
          deleter: PERSON,
          chat: { select: { title: true, created_by: true } },
        },
      }),
    ]);

    const out: TrashEntry[] = [];
    const base = (deletedAt: Date) => ({
      deleted_at: deletedAt,
      purge_at: purgeAt(deletedAt),
      days_left: daysLeft(deletedAt, now),
    });

    for (const project of projects) {
      if (!project.deleted_at) continue;
      const owner = project.created_by === userId;
      out.push({
        kind: 'project',
        id: project.id,
        title: project.title,
        ...base(project.deleted_at),
        deleted_by: project.deleter,
        owner: project.creator,
        place: { kind: 'personal', id: null, title: null, available: true },
        can_restore: true,
        can_delete_forever: owner,
        delete_refusal: owner
          ? null
          : "Only the project's owner can delete it for good.",
        detail: {
          chats: project._count.chats,
          members: project._count.members,
        },
      });
    }

    // Where each trashed chat was: its project, when that is still there and the person may add chats to it.
    const projectIds = [
      ...new Set(chats.map((chat) => chat.trashed_project_id).filter(Boolean)),
    ] as string[];
    const places = new Map<string, TrashPlace>();
    for (const projectId of projectIds) {
      const access = await getProjectAccess(this.prisma, userId, projectId);
      // Read whatever its state: a project in the person's own trash is named, one out of their reach is not.
      const project = await this.prisma.project.findUnique({
        where: { id: projectId },
        select: {
          title: true,
          deleted_at: true,
          created_by: true,
          deleted_by: true,
        },
      });
      const theirs =
        project?.created_by === userId || project?.deleted_by === userId;
      const state: TrashPlace['state'] = access?.role
        ? 'in_use'
        : !project
          ? 'gone'
          : project.deleted_at && theirs
            ? 'in_trash'
            : 'no_access';
      places.set(projectId, {
        kind: 'project',
        id: projectId,
        title:
          state === 'in_use' || state === 'in_trash'
            ? (project?.title ?? null)
            : null,
        available: projectRoleAllows(access?.role ?? null, 'write'),
        state,
      });
    }
    for (const chat of chats) {
      if (!chat.deleted_at) continue;
      const owner = chat.created_by === userId;
      out.push({
        kind: 'chat',
        id: chat.id,
        title: chat.title,
        ...base(chat.deleted_at),
        deleted_by: chat.deleter,
        owner: chat.creator,
        place: chat.trashed_project_id
          ? (places.get(chat.trashed_project_id) ?? {
              kind: 'project',
              id: chat.trashed_project_id,
              title: null,
              available: false,
            })
          : { kind: 'personal', id: null, title: null, available: true },
        can_restore: true,
        can_delete_forever: owner,
        delete_refusal: owner
          ? null
          : "Only the chat's owner can delete it for good.",
        detail: {
          messages: chat._count.messages,
          papers: chat._count.pdfs,
          panels: chat._count.panels,
          recordings: chat._count.recordings,
        },
      });
    }

    // A panel, a paper, or a recording goes back into its chat, so the person must still be able to write there.
    const chatIds = [
      ...new Set([
        ...panels.map((p) => p.chat_id),
        ...papers.map((p) => p.chat_id),
        ...recordings.map((r) => r.chat_id),
      ]),
    ];
    const writable = new Map<string, boolean>();
    for (const chatId of chatIds)
      writable.set(
        chatId,
        chatAccessAllows(
          await getChatAccess(this.prisma, userId, chatId),
          'write',
        ),
      );

    for (const panel of panels) {
      if (!writable.get(panel.chat_id)) continue;
      if (
        !mine(panel.created_by, panel.deleted_by) &&
        panel.chat.created_by !== userId
      )
        continue;
      const deletedAt = panel.deleted_at ?? panel.last_modified_at;
      const owner =
        panel.created_by === userId || panel.chat.created_by === userId;
      out.push({
        kind: 'panel',
        id: panel.id,
        title: panel.title,
        ...base(deletedAt),
        deleted_by: panel.deleter,
        owner: panel.creator,
        place: {
          kind: 'chat',
          id: panel.chat_id,
          title: panel.chat.title,
          available: true,
        },
        can_restore: true,
        can_delete_forever: owner,
        delete_refusal: owner
          ? null
          : "Only the panel's creator or the chat's owner can delete it for good.",
        detail: { panel_kind: panelKind(panel.type) },
      });
    }
    for (const paper of papers) {
      if (!writable.get(paper.chat_id)) continue;
      const deletedAt = paper.deleted_at ?? paper.uploaded_at;
      const owner =
        paper.uploaded_by === userId || paper.chat.created_by === userId;
      out.push({
        kind: 'paper',
        id: paper.id,
        title: paper.file_name,
        ...base(deletedAt),
        deleted_by: paper.deleter,
        owner: paper.uploader,
        place: {
          kind: 'chat',
          id: paper.chat_id,
          title: paper.chat.title,
          available: true,
        },
        can_restore: true,
        can_delete_forever: owner,
        delete_refusal: owner
          ? null
          : "Only the person who added this paper or the chat's owner can delete it for good.",
        detail: { file_size: paper.file_size },
      });
    }
    for (const recording of recordings) {
      if (!writable.get(recording.chat_id) || !recording.deleted_at) continue;
      const owner =
        recording.created_by === userId || recording.chat.created_by === userId;
      out.push({
        kind: 'recording',
        id: recording.id,
        title: recording.title,
        ...base(recording.deleted_at),
        deleted_by: recording.deleter,
        owner: recording.creator,
        place: {
          kind: 'chat',
          id: recording.chat_id,
          title: recording.chat.title,
          available: true,
        },
        can_restore: true,
        can_delete_forever: owner,
        delete_refusal: owner
          ? null
          : "Only the person who added this recording or the chat's owner can delete it for good.",
        detail: {
          recording_kind: recording.kind,
          duration_ms: recording.duration_ms,
        },
      });
    }
    return out;
  }

  /** The one item, as the person's trash shows it; 404 when they do not see it, and it is deleted for good on the spot when it is past its time. */
  private async entry(
    userId: string,
    kind: TrashKind,
    id: string,
  ): Promise<TrashEntry> {
    const found = (await this.entries(userId)).find(
      (entry) => entry.kind === kind && entry.id === id,
    );
    if (!found) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    if (found.purge_at <= this.now()) {
      await this.erase(kind, id, 'purge').catch(() => undefined);
      throw new NotFoundException(EXPIRED);
    }
    return found;
  }

  /* ---------- Restoring ---------- */

  async restore(
    userId: string,
    kind: TrashKind,
    id: string,
  ): Promise<RestoreResult> {
    const entry = await this.entry(userId, kind, id);
    switch (kind) {
      case 'chat':
        return this.restoreChat(userId, entry);
      case 'project':
        return this.restoreProject(userId, entry);
      case 'panel':
        return this.restorePanel(userId, entry);
      case 'paper':
        return this.restorePaper(userId, entry);
      case 'recording':
        return this.restoreRecording(userId, entry);
    }
  }

  private async restoreChat(
    userId: string,
    entry: TrashEntry,
  ): Promise<RestoreResult> {
    const wanted = entry.place.kind === 'project' ? entry.place.id : null;
    const into = wanted && entry.place.available ? wanted : null;
    const { count } = await this.prisma.chat.updateMany({
      where: { id: entry.id, deleted_at: { not: null } },
      data: {
        deleted_at: null,
        deleted_by: null,
        trashed_project_id: null,
        project_id: into,
      },
    });
    if (count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    const moved = Boolean(wanted && !into);
    this.live?.chat(entry.id, {
      type: 'chat.restored',
      chat_id: entry.id,
      project_id: into,
      by: await this.actor(userId),
    });
    return {
      kind: 'chat',
      id: entry.id,
      title: entry.title,
      restored_to: into
        ? {
            kind: 'project',
            id: into,
            title: entry.place.title,
            available: true,
          }
        : { kind: 'personal', id: null, title: null, available: true },
      moved,
      message: moved
        ? entry.place.state === 'in_trash'
          ? `"${entry.title}" is back as a personal chat, because "${entry.place.title}" is in the trash. Restore the project, then move the chat back into it.`
          : entry.place.state === 'gone'
            ? `"${entry.title}" is back as a personal chat, because the project it was in was deleted.`
            : entry.place.title
              ? `"${entry.title}" is back as a personal chat, because you can no longer add chats to "${entry.place.title}".`
              : `"${entry.title}" is back as a personal chat, because you can no longer add chats to the project it was in.`
        : null,
    };
  }

  private async restoreProject(
    userId: string,
    entry: TrashEntry,
  ): Promise<RestoreResult> {
    const { count } = await this.prisma.project.updateMany({
      where: { id: entry.id, deleted_at: { not: null } },
      data: { deleted_at: null, deleted_by: null },
    });
    if (count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    const chats = await this.prisma.chat.findMany({
      where: { project_id: entry.id, ...LIVE_CHAT },
      select: { id: true },
    });
    const by = await this.actor(userId);
    for (const chat of chats)
      this.live?.chat(chat.id, {
        type: 'chat.restored',
        chat_id: chat.id,
        project_id: entry.id,
        by,
      });
    return {
      kind: 'project',
      id: entry.id,
      title: entry.title,
      restored_to: { kind: 'personal', id: null, title: null, available: true },
      moved: false,
      message: null,
    };
  }

  private async restorePanel(
    userId: string,
    entry: TrashEntry,
  ): Promise<RestoreResult> {
    const chatId = entry.place.id!;
    await assertChatAccess(this.prisma, userId, chatId, 'write').catch(() => {
      throw new ConflictException(
        'The chat this panel was in is in the trash or you can no longer change it. Restore the chat first.',
      );
    });
    const count = await this.prisma.panel.count({
      where: { chat_id: chatId, ...LIVE_PANEL },
    });
    if (count >= MAX_PANELS_PER_CHAT)
      throw new ConflictException(
        `"${entry.place.title}" already has ${MAX_PANELS_PER_CHAT} panels, the most a chat holds. Move one to the trash, then restore this one.`,
      );
    const restored = await this.prisma.panel.updateMany({
      where: { id: entry.id, is_active: false },
      data: { is_active: true, deleted_at: null, deleted_by: null },
    });
    if (restored.count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    this.live?.panel(chatId, entry.id, 'created', userId, {
      trash: 'restored',
      title: entry.title,
      kind: entry.detail.panel_kind,
    });
    return {
      kind: 'panel',
      id: entry.id,
      title: entry.title,
      restored_to: entry.place,
      moved: false,
      message: null,
    };
  }

  private async restorePaper(
    userId: string,
    entry: TrashEntry,
  ): Promise<RestoreResult> {
    const chatId = entry.place.id!;
    await assertChatAccess(this.prisma, userId, chatId, 'write').catch(() => {
      throw new ConflictException(
        'The chat this paper was in is in the trash or you can no longer change it. Restore the chat first.',
      );
    });
    const restored = await this.prisma.pDF.updateMany({
      where: { id: entry.id, is_active: false },
      data: { is_active: true, deleted_at: null, deleted_by: null },
    });
    if (restored.count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    this.live?.paper(chatId, entry.id, 'added', userId, {
      trash: 'restored',
      file_name: entry.title,
    });
    return {
      kind: 'paper',
      id: entry.id,
      title: entry.title,
      restored_to: entry.place,
      moved: false,
      message: null,
    };
  }

  private async restoreRecording(
    userId: string,
    entry: TrashEntry,
  ): Promise<RestoreResult> {
    const chatId = entry.place.id!;
    await assertChatAccess(this.prisma, userId, chatId, 'write').catch(() => {
      throw new ConflictException(
        'The chat this recording was in is in the trash or you can no longer change it. Restore the chat first.',
      );
    });
    const restored = await this.prisma.recording.updateMany({
      where: { id: entry.id, deleted_at: { not: null } },
      data: { deleted_at: null, deleted_by: null },
    });
    if (restored.count === 0) throw new NotFoundException(TRASH_ITEM_NOT_FOUND);
    this.live?.recording(chatId, entry.id, 'added', userId, {
      trash: 'restored',
      title: entry.title,
    });
    TrashService.recordingHook?.restored(entry.id);
    return {
      kind: 'recording',
      id: entry.id,
      title: entry.title,
      restored_to: entry.place,
      moved: false,
      message: null,
    };
  }

  /* ---------- Deleting for good ---------- */

  /** From the trash: only its owner (see the rules above). */
  async deleteForever(
    userId: string,
    kind: TrashKind,
    id: string,
  ): Promise<void> {
    const entry = await this.entry(userId, kind, id);
    if (!entry.can_delete_forever)
      throw new ForbiddenException(
        `${entry.delete_refusal} You can restore it.`,
      );
    await this.erase(kind, id, kind, userId);
  }

  /** A panel deleted for good straight from the chat (the older route): its creator or the chat's owner, as before. */
  async deletePanelNow(
    userId: string,
    panelId: string,
  ): Promise<{ id: string; deleted: true; permanent: true }> {
    const { row, access } = await assertPanelAccess(
      this.prisma,
      userId,
      panelId,
      'write',
    );
    if (row.created_by !== userId && !access.isOwner)
      throw new ForbiddenException(
        "Only the panel's creator or the chat's owner can delete it for good.",
      );
    await this.erase('panel', panelId, 'panel', userId);
    return { id: panelId, deleted: true, permanent: true };
  }

  /** A paper deleted for good straight from the chat (the older route): its uploader or the chat's owner. */
  async deletePaperNow(userId: string, pdfId: string): Promise<void> {
    const { row, access } = await assertPdfAccess(
      this.prisma,
      userId,
      pdfId,
      'write',
    );
    if (row.uploaded_by !== userId && !access.isOwner)
      throw new ForbiddenException(
        "Only the person who added this paper or the chat's owner can delete it for good.",
      );
    await this.erase('paper', pdfId, 'paper', userId);
  }

  /** Deletes the rows for good, then the stored objects they alone pointed at. Safe against the purge doing the same at once: whichever runs second finds nothing. */
  async erase(
    kind: TrashKind,
    id: string,
    reason: string,
    by: string | null = null,
  ): Promise<RemovalReport | null> {
    const scope: DeletionScope =
      kind === 'chat'
        ? { chatIds: [id] }
        : kind === 'project'
          ? { projectIds: [id] }
          : kind === 'panel'
            ? { panelIds: [id] }
            : kind === 'recording'
              ? { recordingIds: [id] }
              : { pdfIds: [id] };
    const chatOf =
      kind === 'panel'
        ? await this.prisma.panel.findUnique({
            where: { id },
            select: { chat_id: true },
          })
        : kind === 'paper'
          ? await this.prisma.pDF.findUnique({
              where: { id },
              select: { chat_id: true },
            })
          : kind === 'recording'
            ? await this.prisma.recording.findUnique({
                where: { id },
                select: { chat_id: true },
              })
            : null;
    const projectChats =
      kind === 'project'
        ? await this.prisma.chat.findMany({
            where: { project_id: id },
            select: { id: true },
          })
        : [];
    const collected = this.cleanup
      ? await this.cleanup.collect(scope)
      : { keys: [], panelIds: [], fileIds: [] };
    const { count } =
      kind === 'chat'
        ? await this.prisma.chat.deleteMany({ where: { id } })
        : kind === 'project'
          ? await this.prisma.project.deleteMany({ where: { id } })
          : kind === 'panel'
            ? await this.prisma.panel.deleteMany({ where: { id } })
            : kind === 'recording'
              ? await this.prisma.recording.deleteMany({ where: { id } })
              : await this.prisma.pDF.deleteMany({ where: { id } });
    if (count === 0) return null;
    for (const panelId of collected.panelIds)
      await this.liveDocs?.forget(panelId).catch(() => undefined);
    if (kind === 'panel' && chatOf)
      this.live?.panel(chatOf.chat_id, id, 'deleted', by, {
        trash: 'deleted_forever',
      });
    if (kind === 'paper' && chatOf)
      this.live?.paper(chatOf.chat_id, id, 'deleted', by, {
        trash: 'deleted_forever',
      });
    if (kind === 'recording' && chatOf)
      this.live?.recording(chatOf.chat_id, id, 'deleted', by, {
        trash: 'deleted_forever',
      });
    if (kind === 'chat') this.live?.chatDeleted(id);
    for (const chat of projectChats) this.live?.chatDeleted(chat.id);
    if (!this.cleanup) return null;
    const orphanFiles = await this.cleanup.dropOrphanFiles(collected.fileIds);
    return this.cleanup.remove([...collected.keys, ...orphanFiles], reason);
  }

  /* ---------- Many at once ---------- */

  async restoreMany(
    userId: string,
    items: { kind: TrashKind; id: string }[],
  ): Promise<BulkResult[]> {
    const results: BulkResult[] = [];
    // Projects first, so a chat whose project comes back in the same request goes back into it.
    const ordered = [...items].sort(
      (a, b) => Number(b.kind === 'project') - Number(a.kind === 'project'),
    );
    for (const item of ordered) {
      try {
        results.push({
          ok: true,
          ...(await this.restore(userId, item.kind, item.id)),
        });
      } catch (error) {
        results.push(this.failure(item, error));
      }
    }
    return results;
  }

  async deleteForeverMany(
    userId: string,
    items: { kind: TrashKind; id: string }[],
  ): Promise<BulkResult[]> {
    const results: BulkResult[] = [];
    for (const item of items) {
      try {
        await this.deleteForever(userId, item.kind, item.id);
        results.push({ ok: true, kind: item.kind, id: item.id });
      } catch (error) {
        results.push(this.failure(item, error));
      }
    }
    return results;
  }

  /** Deletes for good everything in the person's trash that they may; what they may only restore stays. */
  async empty(
    userId: string,
  ): Promise<{ deleted: number; kept: number; failed: number }> {
    const { items } = await this.list(userId);
    let deleted = 0;
    let failed = 0;
    for (const item of items.filter((entry) => entry.can_delete_forever)) {
      try {
        await this.erase(item.kind, item.id, item.kind, userId);
        deleted += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Emptying the trash: a ${item.kind} failed: ${(error as Error)?.name ?? 'error'}`,
        );
      }
    }
    return { deleted, kept: items.length - deleted - failed, failed };
  }

  private failure(
    item: { kind: TrashKind; id: string },
    error: unknown,
  ): BulkResult {
    const status =
      (error as { getStatus?: () => number })?.getStatus?.() ?? 500;
    const response = (
      error as { getResponse?: () => unknown }
    )?.getResponse?.();
    const message =
      status < 500 &&
      response &&
      typeof response === 'object' &&
      'message' in response
        ? String(response.message)
        : 'Something went wrong on our side. Nothing was changed; try again.';
    return { ok: false, kind: item.kind, id: item.id, status, message };
  }

  /* ---------- The purge's side ---------- */

  /** What is past its time, oldest first: projects, then chats trashed on their own, then panels, papers, and recordings. */
  async due(limit: number) {
    const cutoff = purgeCutoff(this.now());
    const [projects, chats, panels, papers, recordings] = await Promise.all([
      this.prisma.project.findMany({
        where: { deleted_at: { lt: cutoff } },
        select: { id: true },
        take: limit,
      }),
      this.prisma.chat.findMany({
        where: { deleted_at: { lt: cutoff } },
        select: { id: true },
        take: limit,
      }),
      this.prisma.panel.findMany({
        where: { is_active: false, deleted_at: { lt: cutoff } },
        select: { id: true },
        take: limit,
      }),
      this.prisma.pDF.findMany({
        where: { is_active: false, deleted_at: { lt: cutoff } },
        select: { id: true },
        take: limit,
      }),
      this.prisma.recording.findMany({
        where: { deleted_at: { lt: cutoff } },
        select: { id: true },
        take: limit,
      }),
    ]);
    return { projects, chats, panels, papers, recordings };
  }

  /** A panel or a paper hidden by a path that did not stamp it (an older writer) enters the trash now, with its full time. */
  async stampUnstamped(): Promise<number> {
    const at = this.now();
    const [panels, papers] = await Promise.all([
      this.prisma.panel.updateMany({
        where: { is_active: false, deleted_at: null },
        data: { deleted_at: at },
      }),
      this.prisma.pDF.updateMany({
        where: { is_active: false, deleted_at: null },
        data: { deleted_at: at },
      }),
    ]);
    return panels.count + papers.count;
  }
}
