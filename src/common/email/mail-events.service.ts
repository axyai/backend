import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/** The email events Axya keeps, as Resend names them without the `email.` prefix. */
export const MAIL_EVENT_TYPES = [
  'sent',
  'delivered',
  'delivery_delayed',
  'bounced',
  'complained',
  'opened',
  'clicked',
  'failed',
  'suppressed',
] as const;
export type MailEventType = (typeof MAIL_EVENT_TYPES)[number];

/** How long events are kept. */
export const MAIL_EVENT_DAYS = 90;
const DAY = 86_400_000;

/** An event from Resend's webhook, already verified: what `verify` returns, narrowed to what is read here. */
export interface ResendEvent {
  type: string;
  created_at: string;
  data: {
    email_id?: string;
    to?: string[];
    subject?: string;
    created_at?: string;
    bounce?: { type?: string; subType?: string; message?: string };
    click?: { link?: string };
    failed?: { reason?: string };
    suppressed?: { type?: string; message?: string };
  };
}

const clip = (text: string | undefined | null, max: number) =>
  text ? text.replace(/\s+/g, ' ').trim().slice(0, max) : null;

/** A link without its query string or fragment, which can carry a sign-in or invitation token. */
export function linkWithoutSecrets(link: string | undefined): string | null {
  if (!link) return null;
  try {
    const url = new URL(link);
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

/**
 * What Resend says happened to the mail Axya sent, kept for the operators' Mail page: one row per webhook message (by its own id, so a retried delivery is stored once), and an address added to `email_suppressions` when it bounced for good, its owner reported the mail as spam, or Resend suppressed it, so `EmailService` stops sending to it.
 */
@Injectable()
export class MailEventsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(MailEventsService.name);
  private timer: NodeJS.Timeout | null = null;
  now = () => new Date();

  constructor(private readonly prisma: PrismaService) {}

  /** Events past MAIL_EVENT_DAYS are removed once a day; several copies of the server doing it at once remove the same rows. */
  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const run = () => void this.purgeOld().catch(() => undefined);
    setTimeout(run, 60_000).unref();
    this.timer = setInterval(run, DAY);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Stores one verified event. Answers what was done with it; an event about something other than a sent message (contacts, domains, inbound mail) is ignored. */
  async record(
    webhookId: string,
    event: ResendEvent,
  ): Promise<'stored' | 'duplicate' | 'ignored'> {
    const type = event.type.startsWith('email.')
      ? event.type.slice('email.'.length)
      : '';
    if (!(MAIL_EVENT_TYPES as readonly string[]).includes(type))
      return 'ignored';
    const data = event.data ?? {};
    const recipients = (data.to ?? [])
      .map((address) => address.trim().toLowerCase())
      .filter(Boolean);
    const detail = this.detailOf(type as MailEventType, data);
    const occurred = new Date(event.created_at);
    const occurredAt = Number.isNaN(occurred.getTime()) ? this.now() : occurred;

    const stored = await this.prisma.emailEvent.createMany({
      data: (recipients.length ? recipients : ['']).map((recipient, index) => ({
        id: index === 0 ? webhookId : `${webhookId}:${index}`,
        email_id: clip(data.email_id, 100) ?? '',
        type,
        recipient: recipient.slice(0, 320),
        subject: clip(data.subject, 300) ?? '',
        detail,
        occurred_at: occurredAt,
      })),
      skipDuplicates: true,
    });
    if (stored.count === 0) return 'duplicate';

    const permanent =
      (type === 'bounced' && /permanent/i.test(data.bounce?.type ?? '')) ||
      type === 'complained' ||
      type === 'suppressed';
    if (permanent)
      for (const address of recipients)
        await this.prisma.emailSuppression.upsert({
          where: { address },
          create: { address, reason: type, detail },
          update: {},
        });
    return 'stored';
  }

  private detailOf(type: MailEventType, data: ResendEvent['data']) {
    switch (type) {
      case 'bounced':
        return clip(
          [data.bounce?.type, data.bounce?.subType, data.bounce?.message]
            .filter(Boolean)
            .join(': '),
          500,
        );
      case 'clicked':
        return linkWithoutSecrets(data.click?.link);
      case 'failed':
        return clip(data.failed?.reason, 500);
      case 'suppressed':
        return clip(
          [data.suppressed?.type, data.suppressed?.message]
            .filter(Boolean)
            .join(': '),
          500,
        );
      default:
        return null;
    }
  }

  /** Whether mail to this address is held back. A failed lookup answers false: mail that cannot be checked still goes. */
  async suppressed(address: string): Promise<boolean> {
    try {
      return (
        (await this.prisma.emailSuppression.count({
          where: { address: address.trim().toLowerCase() },
        })) > 0
      );
    } catch {
      return false;
    }
  }

  /** Removes events older than MAIL_EVENT_DAYS; answers how many went. */
  async purgeOld(): Promise<number> {
    const { count } = await this.prisma.emailEvent.deleteMany({
      where: {
        received_at: {
          lt: new Date(this.now().getTime() - MAIL_EVENT_DAYS * DAY),
        },
      },
    });
    if (count)
      this.logger.log(
        `Removed ${count} mail events past ${MAIL_EVENT_DAYS} days.`,
      );
    return count;
  }
}
