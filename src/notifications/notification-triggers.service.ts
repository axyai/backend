/**
 * What raises a notification, one method per event, each called from the one place in the services where the event happens (named on each method). The callers do not wait: every method here is started with `void`, reads what it needs itself, and never throws, so a notification failing never fails or slows the action. The title and the excerpt are built here from stored rows; the actor never hears about their own action; people who have the chat open (the live room knows: yjs/yjs.gateway.ts `peopleIn`) are not told about a message or a paper they are watching.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PlanLimitsService } from '../common/plan-limits.service';
import { PrismaService } from '../prisma/prisma.service';
import { LIVE_CHAT, TRASH_MS } from '../common/access/trash';
import { chatAccessAllows, getChatAccess } from '../common/access/chat-access';
import {
  MEASURE_LIMIT,
  monthStart,
  type MonthlyMeasure,
} from '../common/plan-limits';
import { excerptOf, mentionedUsernames } from './mentions';
import { siteDomain } from '../common/site';

/** Where a suspended person writes. */
export const supportAddress = () => `contact@${siteDomain()}`;
import { NotificationsService } from './notifications.service';

/** A plan limit is "near" from this share of it. */
export const NEAR_LIMIT = 0.8;
/** Things in the trash are announced this long before they are deleted for good. */
export const TRASH_NOTICE_MS = 3 * 24 * 60 * 60_000;

const quote = (title: string) => `“${title.trim() || 'Untitled'}”`;
const roleWords: Record<string, string> = {
  owner: 'an owner',
  admin: 'an admin',
  editor: 'an editor',
  viewer: 'a viewer',
};
const MEASURE_WORDS: Record<string, [string, string]> = {
  messages: ['message', 'messages'],
  audio_recordings: ['audio recording', 'audio recordings'],
  video_seconds: ['second of video', 'seconds of video'],
};

type Rect = { x: number; y: number; width: number; height: number };

function rectsOf(row: { rects: unknown; bounding_box: unknown }): Rect[] {
  const valid = (r: unknown): r is Rect =>
    !!r &&
    typeof r === 'object' &&
    ['x', 'y', 'width', 'height'].every(
      (key) => typeof (r as Record<string, unknown>)[key] === 'number',
    );
  if (Array.isArray(row.rects) && row.rects.length)
    return row.rects.filter(valid);
  return valid(row.bounding_box) ? [row.bounding_box] : [];
}

/** Whether two highlights cover any of the same area of a page. */
export function overlaps(a: Rect[], b: Rect[]): boolean {
  return a.some((p) =>
    b.some(
      (q) =>
        Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x) > 0 &&
        Math.min(p.y + p.height, q.y + q.height) - Math.max(p.y, q.y) > 0,
    ),
  );
}

/** The hour of the day, local to the person, from which a day's card reminder is raised. */
const REVIEW_HOUR = 8;

/** The date and hour at a moment in a time zone; an unknown zone counts as UTC. */
export function localDay(
  at: Date,
  timeZone: string,
): { date: string; hour: number } {
  const partsIn = (zone: string) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at);
    const part = (type: string) =>
      parts.find((entry) => entry.type === type)?.value ?? '';
    return {
      date: `${part('year')}-${part('month')}-${part('day')}`,
      hour: Number(part('hour')),
    };
  };
  try {
    return partsIn(timeZone);
  } catch {
    return partsIn('UTC');
  }
}

/** Who has a chat open: the live connection's gateway (yjs/yjs.gateway.ts), bound in notifications.module.ts by this token so this file never imports the gateway and its imports. */
export const PRESENCE = Symbol('notification presence');
export interface Presence {
  peopleIn(chatId: string): { user_id: string }[];
}

@Injectable()
export class NotificationTriggers implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationTriggers.name);
  private readonly observer = (event: {
    userId: string;
    measure: MonthlyMeasure;
    limit: number;
    refused: boolean;
  }) => void this.planCounted(event);

  onModuleInit() {
    PlanLimitsService.observer = this.observer;
  }

  onModuleDestroy() {
    if (PlanLimitsService.observer === this.observer)
      PlanLimitsService.observer = null;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional() @Inject(PRESENCE) private readonly gateway?: Presence,
  ) {}

  private async safely(
    what: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(
        `Notifications for ${what} were not raised: ${(error as Error)?.message}`,
      );
    }
  }

  /** Who has the chat open right now, on every server copy. */
  private present(chatId: string): Set<string> {
    try {
      return new Set(
        (this.gateway?.peopleIn(chatId) ?? []).map((entry) => entry.user_id),
      );
    } catch {
      return new Set();
    }
  }

  private async person(id: string | null | undefined) {
    if (!id) return null;
    return this.prisma.user.findUnique({
      where: { id },
      select: { id: true, full_name: true, username: true },
    });
  }

  /* ---------- Messages and mentions ---------- */

  /** A person's message was stored in a chat (messages/messages.service.ts `create`, ai/ai-chat.service.ts after storing a question). Everyone else who can read the chat and does not have it open hears of it; those it names with @username get a mention instead, ranked above messages. */
  messageSent(input: {
    chatId: string;
    messageId: string;
    actorId: string;
    content: string;
  }): Promise<void> {
    return this.safely('a message', async () => {
      const chat = await this.prisma.chat.findFirst({
        where: { id: input.chatId, ...LIVE_CHAT },
        select: {
          title: true,
          created_by: true,
          project_id: true,
          participants: { select: { user_id: true } },
          project: {
            select: {
              created_by: true,
              members: {
                where: { status: 'active' },
                select: { user_id: true },
              },
            },
          },
        },
      });
      if (!chat) return;
      const readers = new Set<string>(
        [
          chat.created_by,
          ...chat.participants.map((p) => p.user_id),
          chat.project?.created_by,
          ...(chat.project?.members.map((m) => m.user_id) ?? []),
        ].filter((id): id is string => Boolean(id)),
      );
      readers.delete(input.actorId);
      if (!readers.size) return;
      const here = this.present(input.chatId);
      const away = [...readers].filter((id) => !here.has(id));
      if (!away.length) return;
      const usernames = mentionedUsernames(input.content);
      const named = usernames.length
        ? await this.prisma.user.findMany({
            where: {
              id: { in: away },
              username: { in: usernames, mode: 'insensitive' },
            },
            select: { id: true },
          })
        : [];
      const mentioned = new Set(named.map((row) => row.id));
      const title = quote(chat.title);
      const excerpt = excerptOf(input.content);
      const link = `/chat/${input.chatId}?message=${input.messageId}`;
      await Promise.all(
        away.map((userId) =>
          mentioned.has(userId)
            ? this.notifications.raise({
                userId,
                kind: 'chat.mention',
                actorId: input.actorId,
                chatId: input.chatId,
                muteProjectId: chat.project_id,
                title: `mentioned you in ${title}`,
                groupTitle: (count, others) =>
                  others
                    ? `and ${others} ${others === 1 ? 'other' : 'others'} mentioned you ${count} times in ${title}`
                    : `mentioned you ${count} times in ${title}`,
                excerpt,
                link,
                groupKey: `chat.mention:${input.chatId}`,
              })
            : this.notifications.raise({
                userId,
                kind: 'chat.message',
                actorId: input.actorId,
                chatId: input.chatId,
                muteProjectId: chat.project_id,
                title: `wrote in ${title}`,
                groupTitle: (count, others) =>
                  others
                    ? `and ${others} ${others === 1 ? 'other' : 'others'} wrote ${count} messages in ${title}`
                    : `wrote ${count} messages in ${title}`,
                excerpt,
                link,
                groupKey: `chat.message:${input.chatId}`,
              }),
        ),
      );
    });
  }

  /* ---------- Sharing ---------- */

  /** project-members.service.ts `addMember` (added directly or by accepting an invitation) and `update` (a new role). */
  projectMember(input: {
    projectId: string;
    userId: string;
    actorId: string;
    change: 'added' | 'role_changed';
    role: string;
  }): Promise<void> {
    return this.safely('a project member', async () => {
      const project = await this.prisma.project.findFirst({
        where: { id: input.projectId, deleted_at: null },
        select: { title: true },
      });
      if (!project) return;
      const role = roleWords[input.role] ?? 'a member';
      await this.notifications.raise({
        userId: input.userId,
        kind:
          input.change === 'added' ? 'project.added' : 'project.role_changed',
        actorId: input.actorId,
        projectId: input.projectId,
        title:
          input.change === 'added'
            ? `added you to ${quote(project.title)} as ${role}`
            : `made you ${role} in ${quote(project.title)}`,
        link: `/project/${input.projectId}`,
      });
    });
  }

  /** project-members.service.ts `remove`, when someone else removed them. The row leads nowhere: they can no longer open the project. */
  projectRemoved(input: {
    projectId: string;
    projectTitle: string;
    userId: string;
    actorId: string;
  }): Promise<void> {
    return this.safely('a project removal', () =>
      this.notifications.raise({
        userId: input.userId,
        kind: 'project.removed',
        actorId: input.actorId,
        subject: `project:${input.projectId}`,
        title: `removed you from ${quote(input.projectTitle)}`,
        link: '/projects',
      }),
    );
  }

  /** chat-participants.service.ts `addParticipant`. */
  chatAdded(input: {
    chatId: string;
    userId: string;
    actorId: string;
  }): Promise<void> {
    return this.safely('a chat participant', async () => {
      const chat = await this.prisma.chat.findFirst({
        where: { id: input.chatId, ...LIVE_CHAT },
        select: { title: true },
      });
      if (!chat) return;
      await this.notifications.raise({
        userId: input.userId,
        kind: 'chat.added',
        actorId: input.actorId,
        chatId: input.chatId,
        title: `added you to the chat ${quote(chat.title)}`,
        link: `/chat/${input.chatId}`,
      });
    });
  }

  /** chat-participants.service.ts `remove`, when the owner removed them. */
  chatRemoved(input: {
    chatId: string;
    chatTitle: string;
    userId: string;
    actorId: string;
  }): Promise<void> {
    return this.safely('a chat removal', () =>
      this.notifications.raise({
        userId: input.userId,
        kind: 'chat.removed',
        actorId: input.actorId,
        subject: `chat:${input.chatId}`,
        title: `removed you from the chat ${quote(input.chatTitle)}`,
        link: '/chats',
      }),
    );
  }

  /** modules/collaboration/collaboration-invite.service.ts `createInvite`, for an address that already has an account. The invitation went by mail already, so this row is never mailed; it leads to the invitation itself, which only that account can accept. */
  invited(input: {
    type: 'project' | 'chat';
    resourceId: string;
    email: string;
    actorId: string;
    link: string;
  }): Promise<void> {
    return this.safely('an invitation', async () => {
      const [invitee, title] = await Promise.all([
        this.prisma.user.findUnique({
          where: { email: input.email },
          select: { id: true },
        }),
        input.type === 'project'
          ? this.prisma.project
              .findFirst({
                where: { id: input.resourceId, deleted_at: null },
                select: { title: true },
              })
              .then((row) => row?.title ?? null)
          : this.prisma.chat
              .findFirst({
                where: { id: input.resourceId, ...LIVE_CHAT },
                select: { title: true },
              })
              .then((row) => row?.title ?? null),
      ]);
      if (!invitee || title === null) return;
      await this.notifications.raise({
        userId: invitee.id,
        kind: input.type === 'project' ? 'project.invited' : 'chat.invited',
        actorId: input.actorId,
        subject: `${input.type}:${input.resourceId}`,
        title: `invited you to ${input.type === 'project' ? 'the project' : 'the chat'} ${quote(title)}`,
        link: input.link,
        noEmail: true,
        dedupeKey: `invite:${input.type}:${input.resourceId}:${input.link.slice(-16)}`,
      });
    });
  }

  /* ---------- Comments on papers ---------- */

  /** modules/pdf/pdf.service.ts, when a highlight with a comment is made or a highlight gains one. Whoever made a highlight on the same page that it covers hears of it: a comment on their highlight, or a reply to their comment. */
  highlightCommented(input: {
    highlightId: string;
    actorId: string;
  }): Promise<void> {
    return this.safely('a comment', async () => {
      const comment = await this.prisma.pDFHighlight.findUnique({
        where: { id: input.highlightId },
        select: {
          id: true,
          pdf_id: true,
          page_number: true,
          note: true,
          rects: true,
          bounding_box: true,
          pdf: {
            select: {
              chat_id: true,
              file_name: true,
              is_active: true,
              deleted_at: true,
            },
          },
        },
      });
      if (
        !comment?.note?.trim() ||
        !comment.pdf.is_active ||
        comment.pdf.deleted_at
      )
        return;
      const area = rectsOf(comment);
      const others = await this.prisma.pDFHighlight.findMany({
        where: {
          pdf_id: comment.pdf_id,
          page_number: comment.page_number,
          id: { not: comment.id },
          created_by: { not: input.actorId },
        },
        select: {
          id: true,
          created_by: true,
          is_comment: true,
          rects: true,
          bounding_box: true,
        },
      });
      const told = new Set<string>();
      for (const other of others) {
        if (told.has(other.created_by) || !overlaps(area, rectsOf(other)))
          continue;
        const access = await getChatAccess(
          this.prisma,
          other.created_by,
          comment.pdf.chat_id,
        );
        if (!chatAccessAllows(access, 'read')) continue;
        told.add(other.created_by);
        const reply = other.is_comment;
        const file = quote(comment.pdf.file_name.replace(/\.pdf$/i, ''));
        await this.notifications.raise({
          userId: other.created_by,
          kind: reply ? 'pdf.reply' : 'pdf.comment',
          actorId: input.actorId,
          chatId: comment.pdf.chat_id,
          pdfId: comment.pdf_id,
          muteProjectId: access?.projectId ?? null,
          title: reply
            ? `replied to your comment on page ${comment.page_number} of ${file}`
            : `commented on your highlight on page ${comment.page_number} of ${file}`,
          groupTitle: (count) =>
            reply
              ? `and others left ${count} replies to your comment on page ${comment.page_number} of ${file}`
              : `and others left ${count} comments on your highlight on page ${comment.page_number} of ${file}`,
          excerpt: excerptOf(comment.note),
          link: `/chat/${comment.pdf.chat_id}?pdf=${comment.pdf_id}&page=${comment.page_number}`,
          groupKey: `pdf.comment:${other.id}`,
        });
      }
    });
  }

  /* ---------- Papers, libraries, and long runs ---------- */

  /** modules/pdf/pdf-reading.service.ts, when a paper's text was read or could not be read. Told to whoever brought it in, unless they have its chat open. */
  paperRead(input: { pdfId: string; ok: boolean }): Promise<void> {
    return this.safely('a paper', async () => {
      const pdf = await this.prisma.pDF.findFirst({
        where: { id: input.pdfId, is_active: true, deleted_at: null },
        select: {
          chat_id: true,
          file_name: true,
          uploaded_by: true,
          total_pages: true,
          text_error: true,
          text_notice: true,
          chat: { select: { project_id: true } },
        },
      });
      if (!pdf || this.present(pdf.chat_id).has(pdf.uploaded_by)) return;
      const file = quote(pdf.file_name.replace(/\.pdf$/i, ''));
      await this.notifications.raise({
        userId: pdf.uploaded_by,
        kind: input.ok ? 'paper.ready' : 'paper.failed',
        chatId: pdf.chat_id,
        pdfId: input.pdfId,
        muteProjectId: pdf.chat.project_id,
        title: input.ok
          ? `${file} is read${pdf.total_pages ? `: ${pdf.total_pages.toLocaleString('en-US')} ${pdf.total_pages === 1 ? 'page' : 'pages'}` : ''}, and answers can cite it`
          : `${file} could not be read`,
        excerpt: input.ok ? pdf.text_notice : pdf.text_error,
        link: `/chat/${pdf.chat_id}?pdf=${input.pdfId}`,
      });
    });
  }

  /** modules/recordings/recording-worker.service.ts, when a recording's transcript is ready or could not be made. Told to whoever added it, unless they have the chat open. */
  recordingRead(input: { recordingId: string; ok: boolean }): Promise<void> {
    return this.safely('a recording', async () => {
      const recording = await this.prisma.recording.findFirst({
        where: { id: input.recordingId, deleted_at: null },
        select: {
          chat_id: true,
          title: true,
          kind: true,
          created_by: true,
          duration_ms: true,
          error: true,
          chat: { select: { project_id: true } },
        },
      });
      if (
        !recording ||
        this.present(recording.chat_id).has(recording.created_by)
      )
        return;
      const minutes = Math.max(1, Math.round(recording.duration_ms / 60_000));
      await this.notifications.raise({
        userId: recording.created_by,
        kind: input.ok ? 'recording.ready' : 'recording.failed',
        chatId: recording.chat_id,
        recordingId: input.recordingId,
        muteProjectId: recording.chat.project_id,
        title: input.ok
          ? `${quote(recording.title)} is transcribed: ${minutes.toLocaleString('en-US')} ${minutes === 1 ? 'minute' : 'minutes'}, and answers can cite it`
          : `${quote(recording.title)} could not be transcribed`,
        excerpt: input.ok ? null : recording.error,
        link: `/chat/${recording.chat_id}?panel=media&rec=${input.recordingId}`,
      });
    });
  }

  /** connections/linked-sources.service.ts, when a long read of a linked repository, folder, or files ends. Told to whoever asked for the read, unless they have its chat open (a project has no presence, so the person is told). */
  sourceRead(input: {
    userId: string;
    sourceId: string;
    chatId: string | null;
    projectId: string | null;
    title: string;
    files: number;
    ok: boolean;
    error?: string | null;
  }): Promise<void> {
    return this.safely('a linked source', async () => {
      if (input.chatId && this.present(input.chatId).has(input.userId)) return;
      const projectOfChat = input.chatId
        ? ((
            await this.prisma.chat.findFirst({
              where: { id: input.chatId, deleted_at: null },
              select: { project_id: true },
            })
          )?.project_id ?? null)
        : null;
      await this.notifications.raise({
        userId: input.userId,
        kind: input.ok ? 'source.ready' : 'source.failed',
        chatId: input.chatId,
        projectId: input.projectId,
        muteProjectId: projectOfChat,
        subject: `source:${input.sourceId}`,
        title: input.ok
          ? `${quote(input.title)} is read: ${input.files.toLocaleString('en-US')} ${input.files === 1 ? 'file' : 'files'}, and answers can cite it`
          : `${quote(input.title)} could not be read`,
        excerpt: input.ok ? null : (input.error ?? null),
        link: input.chatId
          ? `/chat/${input.chatId}`
          : `/project/${input.projectId}`,
      });
    });
  }

  /** modules/library/library-match.service.ts, when no imported paper of a library is waiting to be matched any more. Told to the library's owner, or for a project's library to the person who imported last. */
  libraryMatched(input: { libraryId: string; since: Date }): Promise<void> {
    return this.safely('a library import', async () => {
      const library = await this.prisma.library.findUnique({
        where: { id: input.libraryId },
        select: {
          user_id: true,
          project_id: true,
          project: { select: { title: true, deleted_at: true } },
        },
      });
      if (!library || library.project?.deleted_at) return;
      const waiting = await this.prisma.catalogPaper.count({
        where: { library_id: input.libraryId, pending_key: { not: null } },
      });
      if (waiting) return;
      const importer =
        library.user_id ??
        (
          await this.prisma.libraryItem.findFirst({
            where: { library_id: input.libraryId, added_by: { not: null } },
            orderBy: { added_at: 'desc' },
            select: { added_by: true },
          })
        )?.added_by;
      if (!importer) return;
      const kept = await this.prisma.catalogPaper.count({
        where: {
          library_id: input.libraryId,
          match_error: { not: null },
          checked_at: { gte: input.since },
        },
      });
      await this.notifications.raise({
        userId: importer,
        kind: 'library.matched',
        libraryId: input.libraryId,
        title: `Your imported papers ${library.project ? `in ${quote(library.project.title)} ` : ''}are matched with the paper indexes`,
        excerpt: kept
          ? `${kept} ${kept === 1 ? 'paper was' : 'papers were'} not found and kept the details from your file.`
          : null,
        link: library.project_id
          ? `/papers?view=library&project=${library.project_id}`
          : '/papers?view=library',
        dedupeKey: `library:${input.libraryId}:${input.since.getTime()}`,
      });
    });
  }

  /** ai/fusion/fusion.service.ts at the end of a fusion, and the research service at the end of a research run (`kind: 'research'`). Told to the person who started it, unless they have its chat open. */
  runFinished(input: {
    userId: string;
    chatId: string;
    messageId: string | null;
    ok: boolean;
    kind: 'fusion' | 'research';
  }): Promise<void> {
    return this.safely('a long answer', async () => {
      if (this.present(input.chatId).has(input.userId)) return;
      const chat = await this.prisma.chat.findFirst({
        where: { id: input.chatId, ...LIVE_CHAT },
        select: { title: true, project_id: true },
      });
      if (!chat) return;
      const what = input.kind === 'fusion' ? 'fused answer' : 'research';
      await this.notifications.raise({
        userId: input.userId,
        kind:
          input.kind === 'research'
            ? 'research.finished'
            : input.ok
              ? 'run.finished'
              : 'run.failed',
        chatId: input.chatId,
        muteProjectId: chat.project_id,
        title: input.ok
          ? `Your ${what} in ${quote(chat.title)} is ready`
          : `Your ${what} in ${quote(chat.title)} did not finish`,
        link: `/chat/${input.chatId}${input.messageId ? `?message=${input.messageId}` : ''}`,
      });
    });
  }

  /** The research run's end, for the research service to call (it is not part of this work): one line, `void triggers.researchFinished({ ... })`. */
  researchFinished(input: {
    userId: string;
    chatId: string;
    messageId: string | null;
    ok: boolean;
  }): Promise<void> {
    return this.runFinished({ ...input, kind: 'research' });
  }

  /* ---------- Plan limits ---------- */

  /** common/plan-limits.service.ts `take`, after counting a measure the plan limits (refused or not). Near (80%) and at the limit are each raised once per month per measure. */
  planCounted(input: {
    userId: string;
    measure: MonthlyMeasure;
    limit: number;
    refused: boolean;
    now?: Date;
  }): Promise<void> {
    return this.safely('a plan limit', async () => {
      if (!MEASURE_LIMIT[input.measure] || input.limit <= 0) return;
      const now = input.now ?? new Date();
      const period = monthStart(now);
      const row = await this.prisma.planUsage.findUnique({
        where: {
          user_id_measure_period: {
            user_id: input.userId,
            measure: input.measure,
            period,
          },
        },
        select: { used: true },
      });
      const used = row?.used ?? 0;
      const reached = input.refused || used >= input.limit;
      if (!reached && used < input.limit * NEAR_LIMIT) return;
      const month = period.toISOString().slice(0, 7);
      const [one, many] = MEASURE_WORDS[input.measure] ?? [
        input.measure,
        input.measure,
      ];
      const resets = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
      );
      const resetWords = `${resets.getUTCDate()} ${resets.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
      const amount = (n: number) =>
        `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
      await this.notifications.raise({
        userId: input.userId,
        kind: reached ? 'plan.reached' : 'plan.near',
        subject: `plan:${input.measure}`,
        title: reached
          ? `You have used all ${amount(input.limit)} of your plan this month`
          : `You have used ${amount(Math.min(used, input.limit))} of the ${input.limit.toLocaleString('en-US')} your plan has this month`,
        excerpt: `It resets on ${resetWords}. Usage shows what is left, and plans with more.`,
        link: '/settings/usage',
        dedupeKey: `plan:${input.measure}:${month}:${reached ? 'reached' : 'near'}`,
      });
    });
  }

  /* ---------- The trash ---------- */

  /** The hourly sweep (notification-delivery.service.ts): everything that will be deleted for good within three days, told once to whoever put it in the trash. */
  async trashExpiring(now: Date): Promise<number> {
    const from = new Date(now.getTime() - TRASH_MS);
    const to = new Date(now.getTime() - TRASH_MS + TRASH_NOTICE_MS);
    const window = {
      deleted_at: { gt: from, lte: to },
      deleted_by: { not: null },
    };
    const [projects, chats, panels, pdfs] = await Promise.all([
      // trash: reads what is in the trash on purpose, to say it leaves soon.
      this.prisma.project.findMany({
        where: window,
        select: { id: true, title: true, deleted_at: true, deleted_by: true },
        take: 200,
      }),
      // trash: reads what is in the trash on purpose, to say it leaves soon.
      this.prisma.chat.findMany({
        where: window,
        select: { id: true, title: true, deleted_at: true, deleted_by: true },
        take: 200,
      }),
      // trash: reads what is in the trash on purpose, to say it leaves soon.
      this.prisma.panel.findMany({
        where: window,
        select: { id: true, title: true, deleted_at: true, deleted_by: true },
        take: 200,
      }),
      // trash: reads what is in the trash on purpose, to say it leaves soon.
      this.prisma.pDF.findMany({
        where: window,
        select: {
          id: true,
          file_name: true,
          deleted_at: true,
          deleted_by: true,
        },
        take: 200,
      }),
    ]);
    const items = [
      ...projects.map((row) => ({ ...row, kind: 'project', label: row.title })),
      ...chats.map((row) => ({ ...row, kind: 'chat', label: row.title })),
      ...panels.map((row) => ({ ...row, kind: 'panel', label: row.title })),
      ...pdfs.map((row) => ({
        ...row,
        kind: 'paper',
        label: row.file_name.replace(/\.pdf$/i, ''),
      })),
    ];
    let raised = 0;
    for (const item of items) {
      const gone = new Date(item.deleted_at!.getTime() + TRASH_MS);
      const days = Math.max(
        1,
        Math.ceil((gone.getTime() - now.getTime()) / 86_400_000),
      );
      const row = await this.notifications.raise({
        userId: item.deleted_by!,
        kind: 'trash.expiring',
        subject: `${item.kind}:${item.id}`,
        title: `The ${item.kind} ${quote(item.label)} will be deleted for good in ${days === 1 ? 'a day' : `${days} days`}`,
        excerpt: 'Restore it from the trash to keep it.',
        link: '/trash',
        // One unread row per thing: trashed again later, its new notice replaces the unread old one.
        groupKey: `trash:${item.kind}:${item.id}`,
        dedupeKey: `trash:${item.kind}:${item.id}:${item.deleted_at!.getTime()}`,
      });
      if (row) raised += 1;
    }
    return raised;
  }

  /* ---------- Card review ---------- */

  /** The hourly sweep (notification-delivery.service.ts): for each person with flashcards due, one reminder a day, raised at the first sweep after 8:00 in their own time zone (their notification settings', UTC when unset or unknown). An unread reminder is replaced by the next day's, so there is never more than one. */
  async cardsDue(now: Date): Promise<number> {
    const counts = await this.prisma.flashcard.groupBy({
      by: ['user_id'],
      where: { due: { lte: now } },
      _count: { _all: true },
    });
    if (counts.length === 0) return 0;
    const zones = new Map(
      (
        await this.prisma.notificationSetting.findMany({
          where: { user_id: { in: counts.map((row) => row.user_id) } },
          select: { user_id: true, time_zone: true },
        })
      ).map((row) => [row.user_id, row.time_zone]),
    );
    let raised = 0;
    for (const row of counts) {
      const local = localDay(now, zones.get(row.user_id) ?? 'UTC');
      if (local.hour < REVIEW_HOUR) continue;
      const due = row._count._all;
      const view = await this.notifications.raise({
        userId: row.user_id,
        kind: 'cards.due',
        title: `${due} ${due === 1 ? 'card is' : 'cards are'} due for review`,
        excerpt: 'A few minutes now keeps them in memory.',
        link: '/cards',
        groupKey: 'cards:due',
        dedupeKey: `cards:due:${local.date}`,
      });
      if (view) raised += 1;
    }
    return raised;
  }

  /* ---------- Security (always on) ---------- */

  /** auth/auth.service.ts `completeLogin`, after the session's tokens were made: a sign-in from a browser this account has not used before. */
  signedIn(input: {
    userId: string;
    userAgent: string | null;
    ip: string | null;
    browser: string | null;
    os: string | null;
  }): Promise<void> {
    return this.safely('a sign-in', async () => {
      const seen = await this.prisma.refreshToken.count({
        where: { user_id: input.userId, user_agent: input.userAgent ?? null },
      });
      // The token this sign-in just made is one; more means this browser signed in before.
      if (seen > 1) return;
      const device =
        [input.browser, input.os].filter(Boolean).join(' on ') ||
        'a new device';
      await this.notifications.raise({
        userId: input.userId,
        kind: 'security.sign_in',
        title: `New sign-in to your account from ${device}`,
        excerpt: `${input.ip ? `From the address ${input.ip}. ` : ''}If this was not you, end that session in Settings, Security.`,
        link: '/settings/security',
      });
    });
  }

  /** users/users.service.ts, when two-factor sign-in is turned on or off (or reset by an administrator). */
  twoFactorChanged(input: {
    userId: string;
    on: boolean;
    byAdmin?: boolean;
  }): Promise<void> {
    return this.safely('a two-factor change', () =>
      this.notifications.raise({
        userId: input.userId,
        kind: 'security.two_factor',
        title: input.on
          ? 'Two-factor sign-in was turned on for your account'
          : input.byAdmin
            ? 'Two-factor sign-in was reset for your account by Axya support'
            : 'Two-factor sign-in was turned off for your account',
        excerpt: 'If this was not you, write to support at once.',
        link: '/settings/security',
      }),
    );
  }

  /** admin/admin-actions.service.ts `suspend`: the account's mail says so and how to reach support (it cannot sign in to read the bell). */
  suspended(input: { userId: string }): Promise<void> {
    return this.safely('a suspension', () =>
      this.notifications.raise({
        userId: input.userId,
        kind: 'security.suspended',
        title: 'Your Axya account was suspended',
        excerpt: `You cannot sign in while it is suspended, and what you shared stays available to the people you shared it with. To ask about it, write to ${supportAddress()}.`,
        link: null,
      }),
    );
  }

  /** users/users.service.ts, when sessions are ended (one, or every other one), by the person or by an administrator. */
  sessionsEnded(input: {
    userId: string;
    count: number;
    byAdmin?: boolean;
  }): Promise<void> {
    return this.safely('ended sessions', () =>
      this.notifications.raise({
        userId: input.userId,
        kind: 'security.sessions_ended',
        title: `${input.count === 1 ? 'A session' : `${input.count} sessions`} of your account ${input.count === 1 ? 'was' : 'were'} ended${input.byAdmin ? ' by Axya support' : ''}`,
        excerpt:
          'Those devices are signed out. Settings, Security lists where you are still signed in.',
        link: '/settings/security',
      }),
    );
  }
}
