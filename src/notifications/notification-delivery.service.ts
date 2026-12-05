/**
 * Mail and push for notifications, and the sweeps that raise the time-based ones. Every minute it mails the rows whose mail is due (one message for one row, a digest for several), each person's rows claimed with one conditional update so two server copies never mail the same row. Before anything leaves, it checks again that the person can still see what the row is about (notifications.service.ts `visibleTo`), that the category still mails, and that the chat or project is not muted: a row about a chat that went to the trash sends nothing. Push goes out when a row is raised, to each browser the person registered, and a browser the push service says is gone (or that keeps failing, or expired) is removed.
 *
 * Mail and push leave the server only in production. Anywhere else they are written to the log instead and never handed to the mail service or a push service, so testing notifications in development cannot reach a real inbox or a real device; tests turn `external` on with both services faked.
 */
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../common/email/email.service';
import { siteUrls } from '../common/site';
import { LOCKED, isCategory, type Category } from './notification-kinds';
import { channelsFor } from './notification-rules';
import { buildMail, type MailRow } from './notification-email';
import { NotificationsService, visibleTo } from './notifications.service';
import { signUnsubscribe } from './unsubscribe-token';
import {
  guardedPushFetch,
  sendPush,
  vapidFromEnvironment,
  type PushOutcome,
  type PushRequest,
  type VapidKeys,
} from './web-push';
import { NotificationTriggers } from './notification-triggers.service';

const MAIL_EVERY_MS = 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
/** Rows one mail run takes; the next run takes the rest. */
const MAIL_BATCH = 500;
/** Rows one digest lists; the rest are counted in a line. */
const DIGEST_ROWS = 30;
/** A browser that failed this many times in a row is removed. */
const MAX_PUSH_FAILURES = 5;
/** How long a push service keeps a message for a browser that is offline. */
const PUSH_TTL_S = 24 * 3600;

@Injectable()
export class NotificationDelivery
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(NotificationDelivery.name);
  private timers: NodeJS.Timeout[] = [];
  private mailing: Promise<number> | null = null;
  /** Whether mail and push may leave the server: production only (see above). */
  external: boolean;
  /** Replaced in tests. */
  vapid: VapidKeys | null = vapidFromEnvironment();
  fetcher: typeof fetch = guardedPushFetch();
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
    private readonly triggers: NotificationTriggers,
    private readonly config: ConfigService,
  ) {
    this.external = config.get<string>('NODE_ENV') === 'production';
    this.notifications.pusher = this;
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const mail = setInterval(() => void this.sendDueMail(), MAIL_EVERY_MS);
    const sweep = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    const first = setTimeout(() => void this.sweep(), 90_000);
    this.timers = [mail, sweep, first];
    for (const timer of this.timers) timer.unref();
  }

  onApplicationShutdown() {
    for (const timer of this.timers) clearTimeout(timer);
  }

  /** The hourly sweep: things in the trash that leave within three days, the day's card reminders, and browsers whose subscription expired. */
  async sweep(): Promise<void> {
    try {
      await this.triggers.trashExpiring(this.now());
      await this.triggers.cardsDue(this.now());
      await this.prisma.pushSubscription.deleteMany({
        where: { expires_at: { lt: this.now() } },
      });
    } catch (error) {
      this.logger.warn(
        `The notification sweep stopped: ${(error as Error)?.message}`,
      );
    }
  }

  private secret(): string {
    return this.config.get<string>('JWT_SECRET') ?? '';
  }

  /* ---------- Mail ---------- */

  /** Mails every row that is due, one message per person. Returns how many messages were handed on (or logged). One run at a time on this copy. */
  sendDueMail(): Promise<number> {
    if (this.mailing) return this.mailing;
    this.mailing = this.mailOnce()
      .catch((error: unknown) => {
        this.logger.warn(
          `Notification mail stopped: ${(error as Error)?.message}`,
        );
        return 0;
      })
      .finally(() => {
        this.mailing = null;
      });
    return this.mailing;
  }

  private async mailOnce(): Promise<number> {
    const now = this.now();
    const due = await this.prisma.notification.findMany({
      where: {
        email_due_at: { lte: now },
        OR: [{ read_at: null, dismissed_at: null }, { rank: -1 }],
      },
      select: { id: true, user_id: true },
      orderBy: { email_due_at: 'asc' },
      take: MAIL_BATCH,
    });
    const byPerson = new Map<string, string[]>();
    for (const row of due)
      byPerson.set(row.user_id, [...(byPerson.get(row.user_id) ?? []), row.id]);
    let sent = 0;
    for (const [userId, ids] of byPerson) {
      // Claimed with one conditional update: a row another copy took meanwhile is not mailed twice.
      const stamp = new Date(now.getTime());
      await this.prisma.notification.updateMany({
        where: { id: { in: ids }, email_due_at: { lte: now } },
        data: { email_due_at: null, emailed_at: stamp },
      });
      if (await this.mailPerson(userId, ids, stamp)) sent += 1;
    }
    return sent;
  }

  private async mailPerson(
    userId: string,
    ids: string[],
    stamp: Date,
  ): Promise<boolean> {
    const [person, setting, preference, mutes, rows] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, suspended_at: true },
      }),
      this.prisma.notificationSetting.findUnique({
        where: { user_id: userId },
      }),
      this.prisma.userPreference.findUnique({
        where: { user_id: userId },
        select: { email_notifications: true },
      }),
      this.prisma.notificationMute.findMany({
        where: { user_id: userId },
        select: { chat_id: true, project_id: true },
      }),
      // Access checked again now, not when the row was raised.
      this.prisma.notification.findMany({
        where: {
          id: { in: ids },
          user_id: userId,
          emailed_at: stamp,
          ...visibleTo(userId),
        },
        include: {
          actor: { select: { full_name: true, username: true } },
          chat: { select: { project_id: true } },
        },
        orderBy: [{ category: 'asc' }, { occurred_at: 'desc' }],
      }),
    ]);
    if (!person) return false;
    const mutedChats = new Set(mutes.map((m) => m.chat_id).filter(Boolean));
    const mutedProjects = new Set(
      mutes.map((m) => m.project_id).filter(Boolean),
    );
    const allowed = rows.filter((row) => {
      if (!isCategory(row.category)) return false;
      if (person.suspended_at && row.kind !== 'security.suspended')
        return false;
      if (LOCKED.has(row.category)) return true;
      if (
        !channelsFor(
          setting,
          row.category,
          preference?.email_notifications !== false,
        ).email
      )
        return false;
      if (row.chat_id && mutedChats.has(row.chat_id)) return false;
      const project = row.project_id ?? row.chat?.project_id ?? null;
      return !(project && mutedProjects.has(project));
    });
    if (!allowed.length) return false;
    const shown = allowed.slice(0, DIGEST_ROWS);
    const mailRows: MailRow[] = shown.map((row) => ({
      category: row.category,
      title: row.title,
      excerpt: row.excerpt,
      link: row.link,
      actorName: row.actor ? row.actor.full_name || row.actor.username : null,
      occurred_at: row.occurred_at,
    }));
    const site = siteUrls();
    const api = site.api;
    const built = buildMail(
      mailRows,
      (path) => `${site.frontend}${path.startsWith('/') ? path : `/${path}`}`,
      (category: Category) =>
        `${site.frontend}/unsubscribe?token=${encodeURIComponent(signUnsubscribe(this.secret(), userId, category))}`,
      `${site.frontend}/settings/notifications`,
    );
    const oneClick = built.unsubscribe
      ? `${api}/notifications/unsubscribe?token=${encodeURIComponent(new URL(built.unsubscribe).searchParams.get('token') ?? '')}`
      : null;
    const text =
      allowed.length > shown.length
        ? `${built.text}\n\nAnd ${allowed.length - shown.length} more in Axya.`
        : built.text;
    if (!this.external) {
      this.logger.log(
        `[notification mail, not sent outside production] ${allowed.length} ${allowed.length === 1 ? 'row' : 'rows'} for ${userId}: ${built.subject}`,
      );
      return true;
    }
    return this.email.send({
      to: person.email,
      subject: built.subject,
      text,
      html: built.html,
      ...(oneClick
        ? {
            headers: {
              'List-Unsubscribe': `<${oneClick}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          }
        : {}),
    });
  }

  /* ---------- Push ---------- */

  /** Pushes one row to every browser its person registered, after checking they can still see it. Never throws. */
  async push(target: { id: string; user_id: string }): Promise<void> {
    if (!this.vapid) return;
    const row = await this.prisma.notification.findFirst({
      where: {
        id: target.id,
        user_id: target.user_id,
        ...visibleTo(target.user_id),
      },
      include: { actor: { select: { full_name: true, username: true } } },
    });
    if (!row) return;
    const subscriptions = await this.prisma.pushSubscription.findMany({
      where: { user_id: row.user_id },
    });
    if (!subscriptions.length) return;
    await this.prisma.notification.update({
      where: { id: row.id },
      data: { pushed_at: this.now() },
    });
    const actor = row.actor ? row.actor.full_name || row.actor.username : null;
    const payload = {
      id: row.id,
      title: actor
        ? `${actor} ${row.title}`
        : row.title.charAt(0).toUpperCase() + row.title.slice(1),
      body: row.excerpt ?? '',
      url: row.link ?? '/notifications',
      tag: row.group_key ?? row.id,
      kind: row.kind,
    };
    if (!this.external) {
      this.logger.log(
        `[push, not sent outside production] ${subscriptions.length} ${subscriptions.length === 1 ? 'browser' : 'browsers'} for ${row.user_id}: ${row.kind}`,
      );
      return;
    }
    await Promise.all(
      subscriptions.map(async (subscription) => {
        if (subscription.expires_at && subscription.expires_at < this.now()) {
          await this.prisma.pushSubscription.deleteMany({
            where: { id: subscription.id },
          });
          return;
        }
        const request: PushRequest = {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          payload,
          ttl: PUSH_TTL_S,
          topic: (row.group_key ?? row.id)
            .replace(/[^A-Za-z0-9]/g, '')
            .slice(-32),
        };
        const outcome: PushOutcome = await sendPush(
          request,
          this.vapid!,
          this.fetcher,
        );
        await this.afterPush(subscription.id, subscription.failures, outcome);
      }),
    ).catch((error: unknown) =>
      this.logger.warn(`A push was not sent: ${(error as Error)?.message}`),
    );
  }

  private async afterPush(id: string, failures: number, outcome: PushOutcome) {
    if (outcome === 'sent')
      await this.prisma.pushSubscription.updateMany({
        where: { id },
        data: { failures: 0, last_success_at: this.now() },
      });
    else if (outcome === 'gone' || failures + 1 >= MAX_PUSH_FAILURES)
      await this.prisma.pushSubscription.deleteMany({ where: { id } });
    else
      await this.prisma.pushSubscription.updateMany({
        where: { id },
        data: { failures: { increment: 1 } },
      });
  }
}
