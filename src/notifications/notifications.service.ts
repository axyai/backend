/**
 * Notifications: raising one (`raise`), the person's list, read and dismissed state, their settings, the chats and projects they muted, and the browsers that asked for push. Rows are written only here, from events the services report (notification-triggers.service.ts); nothing a browser sends becomes a title or an excerpt.
 *
 * Raising never throws and never slows the action that caused it: a failure is logged and dropped. The actor is never told about their own action. A muted chat or project and a category turned off stop it before anything is written (security aside). Events of one kind about one thing while the row is unread become that row: its count goes up, it takes the newest actor, excerpt, and link, and it moves to the top. A row for a category kept out of the app is stored already dismissed, only to carry its mail and push (rank -1). Every row is told at once to the person's open tabs (notification-stream.service.ts), pushed when push is on and it is not quiet hours, and given the time its mail is due (notification-rules.ts); the mail and push themselves go through notification-delivery.service.ts, which checks access again before sending.
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LIVE_CHAT } from '../common/access/trash';
import { assertChatAccess } from '../common/access/chat-access';
import { assertProjectAccess } from '../common/access/project-access';
import {
  CATEGORIES,
  CATEGORY_TEXT,
  LOCKED,
  categoryOf,
  isCategory,
  isDigest,
  rankOf,
  type Category,
  type NotificationKind,
} from './notification-kinds';
import {
  EMAIL_REPEAT_MS,
  channelsFor,
  emailDueAt,
  inQuiet,
  mergeChannels,
  quietEnds,
  validTimeZone,
  type StoredSetting,
} from './notification-rules';
import { NotificationStream } from './notification-stream.service';
import {
  acceptableEndpoint,
  fromB64url,
  vapidFromEnvironment,
} from './web-push';

export interface RaiseInput {
  userId: string;
  kind: NotificationKind;
  actorId?: string | null;
  chatId?: string | null;
  projectId?: string | null;
  panelId?: string | null;
  pdfId?: string | null;
  recordingId?: string | null;
  libraryId?: string | null;
  /** The project a chat belongs to, for muting only (the row does not lead into the project). */
  muteProjectId?: string | null;
  subject?: string | null;
  title: string;
  /** The title for a grouped row of `count` events, with `others` other people besides the newest actor. */
  groupTitle?: (count: number, others: number) => string;
  excerpt?: string | null;
  link?: string | null;
  groupKey?: string | null;
  dedupeKey?: string | null;
  /** Mail already went by another way (an invitation): never mail this row. */
  noEmail?: boolean;
}

const ACTOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

type Row = Prisma.NotificationGetPayload<{ include: { actor: typeof ACTOR } }>;

export interface NotificationView {
  id: string;
  kind: string;
  category: string;
  title: string;
  excerpt: string | null;
  link: string | null;
  count: number;
  /** The order among unread rows, higher first (a mention above a message); 0 once read. */
  rank: number;
  actor: {
    id: string;
    name: string;
    username: string;
    avatar_url: string | null;
  } | null;
  others: number;
  read: boolean;
  chat_id: string | null;
  project_id: string | null;
  panel_id: string | null;
  pdf_id: string | null;
  created_at: Date;
  occurred_at: Date;
}

export function toView(row: Row): NotificationView {
  return {
    id: row.id,
    kind: row.kind,
    category: row.category,
    title: row.title,
    excerpt: row.excerpt,
    link: row.link,
    count: row.count,
    rank: row.rank,
    actor: row.actor
      ? {
          id: row.actor.id,
          name: row.actor.full_name || row.actor.username,
          username: row.actor.username,
          avatar_url: row.actor.avatar_url,
        }
      : null,
    others: Math.max(0, row.actor_ids.length - 1),
    read: row.read_at !== null,
    chat_id: row.chat_id,
    project_id: row.project_id,
    panel_id: row.panel_id,
    pdf_id: row.pdf_id,
    created_at: row.created_at,
    occurred_at: row.occurred_at,
  };
}

/** Who may still see a project: its owner and its active members, while it is not in the trash. */
const projectOpenTo = (userId: string): Prisma.ProjectWhereInput => ({
  deleted_at: null,
  OR: [
    { created_by: userId },
    { members: { some: { user_id: userId, status: 'active' } } },
  ],
});

/** The rows this person may still see: each thing a row leads into must be in use and readable by them (common/access/chat-access.ts's rule, written as a query). A row that leads nowhere (an invitation, a removal, security) is always visible. */
export function visibleTo(userId: string): Prisma.NotificationWhereInput {
  return {
    AND: [
      {
        OR: [
          { chat_id: null },
          {
            chat: {
              is: {
                ...LIVE_CHAT,
                OR: [
                  { created_by: userId },
                  { participants: { some: { user_id: userId } } },
                  { project: { is: projectOpenTo(userId) } },
                ],
              },
            },
          },
        ],
      },
      {
        OR: [{ project_id: null }, { project: { is: projectOpenTo(userId) } }],
      },
      {
        OR: [
          { pdf_id: null },
          { pdf: { is: { is_active: true, deleted_at: null } } },
        ],
      },
      {
        OR: [
          { panel_id: null },
          { panel: { is: { is_active: true, deleted_at: null } } },
        ],
      },
      {
        OR: [
          { recording_id: null },
          { recording: { is: { deleted_at: null } } },
        ],
      },
      {
        OR: [
          { library_id: null },
          {
            library: {
              is: {
                OR: [
                  { user_id: userId },
                  { project: { is: projectOpenTo(userId) } },
                ],
              },
            },
          },
        ],
      },
    ],
  };
}

/** A person may keep this many browsers registered for push; past it the oldest goes. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

export interface PushHook {
  push(row: { id: string; user_id: string }): Promise<void>;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  /** Set by the delivery service once it starts, so raising a row can push it without a circular import. */
  pusher: PushHook | null = null;
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly stream?: NotificationStream,
  ) {}

  /* ---------- Raising ---------- */

  /** Writes or updates one person's row for an event, tells their open tabs, and pushes it. Returns the row, or null when nothing was raised. Never throws. */
  async raise(input: RaiseInput): Promise<NotificationView | null> {
    try {
      return await this.raiseOrThrow(input);
    } catch (error) {
      this.logger.warn(
        `A notification (${input.kind}) was not raised: ${(error as Error)?.message ?? 'unknown error'}`,
      );
      return null;
    }
  }

  private async raiseOrThrow(
    input: RaiseInput,
  ): Promise<NotificationView | null> {
    const category = categoryOf(input.kind);
    const locked = LOCKED.has(category);
    if (input.actorId && input.actorId === input.userId && !locked) return null;
    const [person, setting, preference, muted] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: input.userId },
        select: { id: true, suspended_at: true },
      }),
      this.prisma.notificationSetting.findUnique({
        where: { user_id: input.userId },
      }),
      this.prisma.userPreference.findUnique({
        where: { user_id: input.userId },
        select: { email_notifications: true },
      }),
      locked ? Promise.resolve(null) : this.mutedFor(input),
    ]);
    if (!person || (person.suspended_at && input.kind !== 'security.suspended'))
      return null;
    if (muted) return null;
    const channels = channelsFor(
      setting,
      category,
      preference?.email_notifications !== false,
    );
    if (input.noEmail) channels.email = false;
    if (!channels.in_app && !channels.email && !channels.push) return null;
    const now = this.now();
    const rank = rankOf(input.kind);
    // An event raised once already (this month's plan limit, this trashing of a thing) is not raised again, grouped or not.
    if (input.dedupeKey) {
      const seen = await this.prisma.notification.findFirst({
        where: { user_id: input.userId, dedupe_key: input.dedupeKey },
        select: { id: true },
      });
      if (seen) return null;
    }

    let row: Row | null = null;
    if (input.groupKey && channels.in_app) {
      const open = await this.prisma.notification.findFirst({
        where: {
          user_id: input.userId,
          group_key: input.groupKey,
          read_at: null,
          dismissed_at: null,
        },
        orderBy: { occurred_at: 'desc' },
      });
      if (open) {
        const actors = input.actorId
          ? [
              input.actorId,
              ...open.actor_ids.filter((id) => id !== input.actorId),
            ].slice(0, 3)
          : open.actor_ids;
        const count = open.count + 1;
        let due = open.email_due_at;
        if (channels.email && !due) {
          const next = emailDueAt(setting, category, now);
          const earliest = open.emailed_at
            ? quietEnds(
                setting,
                new Date(open.emailed_at.getTime() + EMAIL_REPEAT_MS),
              )
            : next;
          due = next.getTime() >= earliest.getTime() ? next : earliest;
        }
        row = await this.prisma.notification.update({
          where: { id: open.id },
          data: {
            count,
            actor_id: input.actorId ?? open.actor_id,
            actor_ids: actors,
            title:
              input.groupTitle?.(count, Math.max(0, actors.length - 1)) ??
              input.title,
            excerpt: input.excerpt ?? open.excerpt,
            link: input.link ?? open.link,
            occurred_at: now,
            email_due_at: channels.email ? due : null,
            ...(input.dedupeKey ? { dedupe_key: input.dedupeKey } : {}),
          },
          include: { actor: ACTOR },
        });
      }
    }
    if (!row) {
      try {
        row = await this.prisma.notification.create({
          data: {
            user_id: input.userId,
            kind: input.kind,
            category,
            rank: channels.in_app ? rank : -1,
            actor_id: input.actorId ?? null,
            actor_ids: input.actorId ? [input.actorId] : [],
            chat_id: input.chatId ?? null,
            project_id: input.projectId ?? null,
            panel_id: input.panelId ?? null,
            pdf_id: input.pdfId ?? null,
            recording_id: input.recordingId ?? null,
            library_id: input.libraryId ?? null,
            subject: input.subject ?? null,
            title: input.title,
            excerpt: input.excerpt ?? null,
            link: input.link ?? null,
            group_key: input.groupKey ?? null,
            dedupe_key: input.dedupeKey ?? null,
            dismissed_at: channels.in_app ? null : now,
            email_due_at: channels.email
              ? emailDueAt(setting, category, now)
              : null,
            occurred_at: now,
          },
          include: { actor: ACTOR },
        });
      } catch (error) {
        // Raised once already (a plan limit this month, a thing about to leave the trash).
        if ((error as { code?: string }).code === 'P2002') return null;
        throw error;
      }
    }
    const view = toView(row);
    if (channels.in_app)
      this.stream?.publish(input.userId, {
        type: 'notification',
        notification: view,
        unread: await this.unreadCount(input.userId),
      });
    const pushNow =
      channels.push &&
      (locked || !inQuiet(setting, now)) &&
      !(row.pushed_at && now.getTime() - row.pushed_at.getTime() < 60_000);
    if (pushNow && this.pusher)
      void this.pusher
        .push({ id: row.id, user_id: row.user_id })
        .catch(() => undefined);
    return view;
  }

  private async mutedFor(input: RaiseInput): Promise<boolean> {
    const projectId = input.projectId ?? input.muteProjectId ?? null;
    const or: Prisma.NotificationMuteWhereInput[] = [];
    if (input.chatId) or.push({ chat_id: input.chatId });
    if (projectId) or.push({ project_id: projectId });
    if (!or.length) return false;
    const row = await this.prisma.notificationMute.findFirst({
      where: { user_id: input.userId, OR: or },
      select: { id: true },
    });
    return Boolean(row);
  }

  /* ---------- The person's list ---------- */

  private listWhere(
    userId: string,
    filter: { category?: Category; unread?: boolean },
  ): Prisma.NotificationWhereInput {
    return {
      user_id: userId,
      dismissed_at: null,
      ...(filter.category ? { category: filter.category } : {}),
      ...(filter.unread ? { read_at: null } : {}),
      ...visibleTo(userId),
    };
  }

  unreadCount(userId: string): Promise<number> {
    return this.prisma.notification.count({
      where: this.listWhere(userId, { unread: true }),
    });
  }

  /** Unread first (a mention or a security notice above a message), then newest. `next_offset` is null on the last page. */
  async list(
    userId: string,
    options: {
      limit?: number;
      offset?: number;
      category?: string;
      unread?: boolean;
    } = {},
  ) {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 30), 1), 100);
    const offset = Math.max(Math.floor(options.offset ?? 0), 0);
    if (options.category !== undefined && !isCategory(options.category))
      throw new BadRequestException(
        'There is no notification category by that name.',
      );
    const where = this.listWhere(userId, {
      category: options.category,
      unread: options.unread,
    });
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        include: { actor: ACTOR },
        orderBy: [{ rank: 'desc' }, { occurred_at: 'desc' }, { id: 'asc' }],
        skip: offset,
        take: limit + 1,
      }),
      this.unreadCount(userId),
    ]);
    return {
      items: rows.slice(0, limit).map(toView),
      unread,
      offset,
      next_offset: rows.length > limit ? offset + limit : null,
    };
  }

  /** Marks one of the person's rows read or unread. Another person's row, or one they can no longer see, is 404. */
  async markRead(userId: string, id: string, read: boolean) {
    const row = await this.prisma.notification.findFirst({
      where: { id, ...this.listWhere(userId, {}) },
      select: { id: true, kind: true },
    });
    if (!row) throw new NotFoundException('That notification does not exist.');
    await this.prisma.notification.update({
      where: { id },
      data: read
        ? { read_at: this.now(), rank: 0, email_due_at: null }
        : { read_at: null, rank: rankOf(row.kind as NotificationKind) },
    });
    const unread = await this.unreadCount(userId);
    this.stream?.publish(userId, {
      type: 'notification.read',
      ids: [id],
      read,
      unread,
    });
    return { id, read, unread };
  }

  async readAll(userId: string, category?: string) {
    if (category !== undefined && !isCategory(category))
      throw new BadRequestException(
        'There is no notification category by that name.',
      );
    const { count } = await this.prisma.notification.updateMany({
      where: {
        user_id: userId,
        read_at: null,
        dismissed_at: null,
        ...(category ? { category } : {}),
      },
      data: { read_at: this.now(), rank: 0, email_due_at: null },
    });
    const unread = await this.unreadCount(userId);
    this.stream?.publish(userId, {
      type: 'notification.read',
      all: true,
      category: category ?? null,
      read: true,
      unread,
    });
    return { changed: count, unread };
  }

  async dismiss(userId: string, id: string) {
    const { count } = await this.prisma.notification.updateMany({
      where: { id, user_id: userId, dismissed_at: null },
      data: { dismissed_at: this.now(), email_due_at: null },
    });
    if (!count)
      throw new NotFoundException('That notification does not exist.');
    const unread = await this.unreadCount(userId);
    this.stream?.publish(userId, {
      type: 'notification.dismissed',
      id,
      unread,
    });
    return { id, unread };
  }

  /* ---------- Settings ---------- */

  async settings(userId: string) {
    const [setting, preference, mutes, subscriptions] = await Promise.all([
      this.prisma.notificationSetting.findUnique({
        where: { user_id: userId },
      }),
      this.prisma.userPreference.findUnique({
        where: { user_id: userId },
        select: { email_notifications: true, timezone: true },
      }),
      this.prisma.notificationMute.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        select: {
          chat_id: true,
          project_id: true,
          created_at: true,
          // trash: a muted chat in the trash is listed with its flag, so the mute can still be lifted.
          chat: { select: { title: true, deleted_at: true } },
          project: { select: { title: true, deleted_at: true } },
        },
      }),
      this.prisma.pushSubscription.count({ where: { user_id: userId } }),
    ]);
    const emailAllowed = preference?.email_notifications !== false;
    const stored: StoredSetting | null = setting;
    const vapid = vapidFromEnvironment();
    return {
      categories: CATEGORIES.map((id) => ({
        id,
        label: CATEGORY_TEXT[id].label,
        description: CATEGORY_TEXT[id].description,
        locked: LOCKED.has(id),
        channels: channelsFor(stored, id, emailAllowed),
      })),
      email_allowed: emailAllowed,
      digest: setting?.digest ?? 'hourly',
      quiet:
        setting && setting.quiet_start !== null && setting.quiet_end !== null
          ? { start: setting.quiet_start, end: setting.quiet_end }
          : null,
      time_zone:
        setting?.time_zone ??
        (validTimeZone(preference?.timezone) ? preference.timezone : 'UTC'),
      mutes: mutes.map((mute) => ({
        type: mute.chat_id ? ('chat' as const) : ('project' as const),
        id: (mute.chat_id ?? mute.project_id)!,
        title: mute.chat?.title ?? mute.project?.title ?? '',
        in_trash: Boolean(mute.chat?.deleted_at ?? mute.project?.deleted_at),
        muted_at: mute.created_at,
      })),
      push: {
        available: Boolean(vapid),
        public_key: vapid?.publicKey ?? null,
        devices: subscriptions,
      },
    };
  }

  async updateSettings(
    userId: string,
    change: {
      channels?: unknown;
      digest?: unknown;
      quiet_start?: unknown;
      quiet_end?: unknown;
      time_zone?: unknown;
    },
  ) {
    const current = await this.prisma.notificationSetting.findUnique({
      where: { user_id: userId },
    });
    const data: Prisma.NotificationSettingUncheckedCreateInput = {
      user_id: userId,
    };
    if (change.channels !== undefined) {
      try {
        data.channels = mergeChannels(current?.channels ?? {}, change.channels);
      } catch (error) {
        throw new BadRequestException((error as Error).message);
      }
    }
    if (change.digest !== undefined) {
      if (!isDigest(change.digest))
        throw new BadRequestException('digest must be now, hourly, or daily.');
      data.digest = change.digest;
    }
    const minute = (value: unknown, name: string) => {
      if (value === null) return null;
      if (
        !Number.isInteger(value) ||
        (value as number) < 0 ||
        (value as number) >= 1440
      )
        throw new BadRequestException(
          `${name} must be minutes after midnight, from 0 to 1439, or null.`,
        );
      return value as number;
    };
    if (change.quiet_start !== undefined)
      data.quiet_start = minute(change.quiet_start, 'quiet_start');
    if (change.quiet_end !== undefined)
      data.quiet_end = minute(change.quiet_end, 'quiet_end');
    const start =
      data.quiet_start !== undefined
        ? data.quiet_start
        : (current?.quiet_start ?? null);
    const end =
      data.quiet_end !== undefined
        ? data.quiet_end
        : (current?.quiet_end ?? null);
    if ((start === null) !== (end === null))
      throw new BadRequestException(
        'Quiet hours need both a start and an end, or neither.',
      );
    if (start !== null && start === end)
      throw new BadRequestException(
        'Quiet hours cannot start and end at the same time.',
      );
    if (change.time_zone !== undefined) {
      if (!validTimeZone(change.time_zone))
        throw new BadRequestException(
          'time_zone must be a time zone such as Europe/Berlin.',
        );
      data.time_zone = change.time_zone;
    }
    const { user_id: _id, ...update } = data;
    void _id;
    await this.prisma.notificationSetting.upsert({
      where: { user_id: userId },
      create: data,
      update,
    });
    return this.settings(userId);
  }

  /* ---------- Unsubscribing from mail ---------- */

  /** Turns mail off for the category a signed unsubscribe link names. A link works once: pressed again, it says so, and changes nothing if the person has turned that mail back on since. */
  async unsubscribe(claims: { u: string; c: Category; i: string }) {
    const person = await this.prisma.user.findUnique({
      where: { id: claims.u },
      select: { id: true },
    });
    if (!person)
      throw new NotFoundException(
        'That link is for an account that no longer exists.',
      );
    const label = CATEGORY_TEXT[claims.c].label;
    const used = await this.prisma.notificationUnsubscribe
      .create({
        data: { token_id: claims.i, user_id: claims.u, category: claims.c },
      })
      .then(
        () => false,
        (error: { code?: string }) => {
          if (error.code === 'P2002') return true;
          throw error;
        },
      );
    if (used) {
      const setting = await this.prisma.notificationSetting.findUnique({
        where: { user_id: claims.u },
      });
      if (channelsFor(setting, claims.c).email)
        throw new ConflictException(
          `This link was used already, and mail about ${label.toLowerCase()} has been turned on again since. Turn it off in notification settings.`,
        );
      return { category: claims.c, label, unsubscribed: true, already: true };
    }
    const setting = await this.prisma.notificationSetting.findUnique({
      where: { user_id: claims.u },
    });
    const channels = mergeChannels(setting?.channels ?? {}, {
      [claims.c]: { email: false },
    });
    await this.prisma.notificationSetting.upsert({
      where: { user_id: claims.u },
      create: {
        user_id: claims.u,
        channels: channels,
      },
      update: { channels: channels },
    });
    await this.prisma.notification.updateMany({
      where: {
        user_id: claims.u,
        category: claims.c,
        email_due_at: { not: null },
      },
      data: { email_due_at: null },
    });
    return { category: claims.c, label, unsubscribed: true, already: false };
  }

  /* ---------- Muting ---------- */

  async mute(
    userId: string,
    type: 'chat' | 'project',
    id: string,
    muted: boolean,
  ) {
    if (type === 'chat')
      await assertChatAccess(this.prisma, userId, id, 'read');
    else await assertProjectAccess(this.prisma, userId, id, 'read');
    const where =
      type === 'chat'
        ? { user_id_chat_id: { user_id: userId, chat_id: id } }
        : { user_id_project_id: { user_id: userId, project_id: id } };
    if (muted)
      await this.prisma.notificationMute.upsert({
        where,
        create: {
          user_id: userId,
          ...(type === 'chat' ? { chat_id: id } : { project_id: id }),
        },
        update: {},
      });
    else
      await this.prisma.notificationMute.deleteMany({
        where: {
          user_id: userId,
          ...(type === 'chat' ? { chat_id: id } : { project_id: id }),
        },
      });
    return { type, id, muted };
  }

  async muted(userId: string, type: 'chat' | 'project', id: string) {
    if (type === 'chat')
      await assertChatAccess(this.prisma, userId, id, 'read');
    else await assertProjectAccess(this.prisma, userId, id, 'read');
    const row = await this.prisma.notificationMute.findFirst({
      where: {
        user_id: userId,
        ...(type === 'chat' ? { chat_id: id } : { project_id: id }),
      },
      select: { id: true },
    });
    return { type, id, muted: Boolean(row) };
  }

  /* ---------- Push subscriptions ---------- */

  /** Stores a browser's push subscription for this person. The address is the browser's own (whoever holds it is that browser), so registering one another account held moves it here. */
  async subscribe(
    userId: string,
    input: {
      endpoint?: unknown;
      p256dh?: unknown;
      auth?: unknown;
      expiration_time?: unknown;
    },
    userAgent: string | null,
  ) {
    if (!vapidFromEnvironment())
      throw new BadRequestException(
        'Push notifications are not set up on this server.',
      );
    if (!acceptableEndpoint(input.endpoint))
      throw new BadRequestException('That is not a push service address.');
    const key =
      typeof input.p256dh === 'string'
        ? fromB64url(input.p256dh)
        : Buffer.alloc(0);
    const auth =
      typeof input.auth === 'string' ? fromB64url(input.auth) : Buffer.alloc(0);
    if (key.length !== 65 || key[0] !== 4 || auth.length !== 16)
      throw new BadRequestException(
        'The browser sent keys that cannot be used.',
      );
    const expires =
      typeof input.expiration_time === 'number' &&
      Number.isFinite(input.expiration_time)
        ? new Date(input.expiration_time)
        : null;
    const data = {
      user_id: userId,
      p256dh: input.p256dh as string,
      auth: input.auth as string,
      user_agent: userAgent?.slice(0, 300) ?? null,
      expires_at: expires,
      failures: 0,
    };
    await this.prisma.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: { endpoint: input.endpoint, ...data },
      update: data,
    });
    const all = await this.prisma.pushSubscription.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      select: { id: true },
    });
    if (all.length > MAX_PUSH_SUBSCRIPTIONS)
      await this.prisma.pushSubscription.deleteMany({
        where: {
          id: { in: all.slice(MAX_PUSH_SUBSCRIPTIONS).map((row) => row.id) },
        },
      });
    return {
      subscribed: true,
      devices: Math.min(all.length, MAX_PUSH_SUBSCRIPTIONS),
    };
  }

  async unsubscribePush(userId: string, endpoint: unknown) {
    if (typeof endpoint !== 'string')
      throw new BadRequestException('endpoint is required.');
    const { count } = await this.prisma.pushSubscription.deleteMany({
      where: { user_id: userId, endpoint },
    });
    return { removed: count };
  }
}
