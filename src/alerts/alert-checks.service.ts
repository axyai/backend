import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { checkConfig } from '../admin/config-check';
import { checkServices, type ServiceCheck } from '../admin/service-health';
import {
  readWatch,
  STRIPE_LAST_EVENT,
  type StripeEventRecord,
} from '../common/watch-records';
import { PrismaService } from '../prisma/prisma.service';
import { MAX_DELETE_ATTEMPTS } from '../trash/storage-cleanup.service';
import {
  BOUNCE_LIMIT,
  BURST_WINDOW_MS,
  COMPLAINT_LIMIT,
  MAIL_MIN_SENT,
  MAIL_WINDOW_MS,
  PAPER_BURST,
  RECORDING_BURST,
  SWEEP_MS,
  type AlertKindId,
} from './alert-kinds';
import { AlertsService } from './alerts.service';

/** One condition as a check found it: happening (with the rest of the alert's sentence) or not (with the all-clear's). A check that could not tell (its own data did not answer) finds nothing, and the alert stays as it was. */
export interface Finding {
  kind: AlertKindId;
  firing: boolean;
  detail: string;
}

/** The first run, a minute after start, so a deploy's own restart is not taken for an outage. */
const FIRST_AFTER_MS = 60_000;

const DEPENDENCIES: [ServiceCheck['id'], AlertKindId][] = [
  ['database', 'dependency.database'],
  ['redis', 'dependency.redis'],
  ['bucket', 'dependency.bucket'],
  ['ai', 'dependency.ai'],
];

const percent = (share: number) =>
  `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}%`;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/**
 * The checks behind the operators' alerts, from what the panel already knows: the services the System page asks (the database, Redis, the bucket, the AI service) and the mail provider; paper reads and recordings failing in a burst (Operations); stored objects the cleanup gave up deleting (Operations); the last Stripe webhook event (Billing); the bounce and spam-report rates of the last day (Mail); and, in production, a required setting that is missing (System). They run every SWEEP_MS on whichever copy takes the turn (AlertsService.claimSweep), and only while ALERT_WEBHOOK_URL is set; never in tests, where each step is run by hand. A service is called down only when it fails twice, CONFIRM_MS apart, so one slow answer is not an alert.
 */
@Injectable()
export class AlertChecksService
  implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(AlertChecksService.name);
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<Finding[]> | null = null;
  now: () => number = () => Date.now();
  /** The wait before a service that failed is asked again. */
  confirmMs = 15_000;
  /** Asks the services; a test puts a stand-in here. */
  services: () => Promise<ServiceCheck[]> = () =>
    checkServices(this.prisma, this.config);
  /** Asks the mail provider; a test puts a stand-in here. */
  mailProvider: () => Promise<{ ok: boolean; detail: string } | null> = () =>
    this.askResend();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly alerts: AlertsService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || !this.alerts.destination()) return;
    setTimeout(() => void this.kick(), FIRST_AFTER_MS).unref();
    this.timer = setInterval(() => void this.kick(), SWEEP_MS);
    this.timer.unref();
  }

  /** A copy that starts in production with a required setting missing says so at once, before its first turn at the checks. */
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || !this.alerts.destination()) return;
    const finding = this.missingSettings();
    if (finding?.firing)
      void this.alerts
        .raise(finding.kind, finding.detail)
        .catch(() => undefined);
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Runs the checks unless they are already running in this copy, or another copy has this turn. */
  kick(): Promise<Finding[]> {
    this.running ??= (async () => {
      if (!(await this.alerts.claimSweep())) return [];
      return this.sweep();
    })()
      .catch((error: unknown) => {
        this.logger.warn(
          `The alert checks stopped: ${(error as Error)?.name ?? 'error'}`,
        );
        return [];
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** Every check, then each finding raised or cleared. Answers the findings. */
  async sweep(): Promise<Finding[]> {
    const findings = await this.findings();
    await Promise.all(
      findings.map((finding) =>
        (finding.firing
          ? this.alerts.raise(finding.kind, finding.detail)
          : this.alerts.clear(finding.kind, finding.detail)
        ).catch(() => undefined),
      ),
    );
    return findings;
  }

  async findings(): Promise<Finding[]> {
    const groups = await Promise.all([
      this.dependencies(),
      this.mail(),
      this.failingReads(),
      this.storage(),
      this.stripe(),
      this.mailRates(),
    ]);
    const settings = this.missingSettings();
    return [...groups.flat(), ...(settings ? [settings] : [])];
  }

  /** The services, asked twice when one fails. */
  private async dependencies(): Promise<Finding[]> {
    const down = (rows: ServiceCheck[]) =>
      new Set(rows.filter((row) => row.state === 'down').map((row) => row.id));
    let rows = await this.services();
    const first = down(rows);
    if (DEPENDENCIES.some(([id]) => first.has(id))) {
      await new Promise((done) => setTimeout(done, this.confirmMs).unref?.());
      // Down only when down both times; one that failed only the second time is judged on the next turn.
      rows = (await this.services()).map((row) =>
        row.state === 'down' && !first.has(row.id)
          ? { ...row, state: 'ok' as const }
          : row,
      );
    }
    return DEPENDENCIES.map(([id, kind]) => {
      const row = rows.find((item) => item.id === id);
      return {
        kind,
        firing: row?.state === 'down',
        detail:
          row?.state === 'down'
            ? `is not answering: ${row.detail ?? 'it failed.'}`
            : 'is answering again.',
      };
    });
  }

  /** The mail provider, when RESEND_API_KEY is set. */
  private async mail(): Promise<Finding[]> {
    const answer = await this.mailProvider().catch(() => null);
    if (!answer) return [];
    return [
      {
        kind: 'dependency.mail',
        firing: !answer.ok,
        detail: answer.ok
          ? 'is answering again.'
          : `is not answering: ${answer.detail}`,
      },
    ];
  }

  /** Asks Resend for the sending domains with the server's key. A key allowed only to send is refused that list, which still proves Resend answered and knows the key. */
  private async askResend(): Promise<{ ok: boolean; detail: string } | null> {
    const key = this.config.get<string>('RESEND_API_KEY')?.trim();
    if (!key) return null;
    try {
      const { error } = await new Resend(key).domains.list();
      if (!error || error.name === 'restricted_api_key')
        return { ok: true, detail: '' };
      if (error.name === 'invalid_api_key' || error.name === 'missing_api_key')
        return { ok: false, detail: 'Resend refused RESEND_API_KEY.' };
      return {
        ok: false,
        detail: `Resend answered ${error.statusCode ?? 'with an error'} (${error.name}).`,
      };
    } catch {
      return { ok: false, detail: 'Resend could not be reached.' };
    }
  }

  /** Paper reads and recordings that failed within BURST_WINDOW_MS. */
  private async failingReads(): Promise<Finding[]> {
    const since = new Date(this.now() - BURST_WINDOW_MS);
    const minutes = BURST_WINDOW_MS / 60_000;
    try {
      const [papers, recordings] = await Promise.all([
        this.prisma.pDF.count({
          where: {
            deleted_at: null,
            text_status: 'failed',
            OR: [
              { text_started_at: { gte: since } },
              { text_started_at: null, uploaded_at: { gte: since } },
            ],
          },
        }),
        this.prisma.recording.count({
          where: {
            deleted_at: null,
            status: 'failed',
            updated_at: { gte: since },
          },
        }),
      ]);
      return [
        {
          kind: 'papers.failing',
          firing: papers >= PAPER_BURST,
          detail:
            papers >= PAPER_BURST
              ? `are failing: ${plural(papers, 'paper')} could not be read in the last ${minutes} minutes.`
              : 'are succeeding again.',
        },
        {
          kind: 'recordings.failing',
          firing: recordings >= RECORDING_BURST,
          detail:
            recordings >= RECORDING_BURST
              ? `are failing: ${plural(recordings, 'recording')} failed in the last ${minutes} minutes.`
              : 'are succeeding again.',
        },
      ];
    } catch {
      return [];
    }
  }

  /** Stored objects the cleanup gave up deleting: each is still in the bucket. */
  private async storage(): Promise<Finding[]> {
    try {
      const gaveUp = await this.prisma.storageDeletion.count({
        where: { gave_up_at: { not: null } },
      });
      return [
        {
          kind: 'storage.gave_up',
          firing: gaveUp > 0,
          detail:
            gaveUp > 0
              ? `were given up: ${plural(gaveUp, 'stored object')} could not be removed from the bucket after ${MAX_DELETE_ATTEMPTS} tries and ${gaveUp === 1 ? 'is' : 'are'} still there.`
              : 'have all gone through.',
        },
      ];
    } catch {
      return [];
    }
  }

  /** The last Stripe webhook event, by its type and outcome only. Stripe sends a failed event again for days, so the last one failing means one is still failing. */
  private async stripe(): Promise<Finding[]> {
    const last = await readWatch<StripeEventRecord>(
      this.prisma,
      STRIPE_LAST_EVENT,
    );
    if (!last) return [];
    const failed = last.outcome === 'failed';
    return [
      {
        kind: 'stripe.webhook',
        firing: failed,
        detail: failed
          ? `are failing: the last one (${String(last.type).slice(0, 80)}) was not handled, so a payment may not have changed a plan.`
          : 'are being handled again.',
      },
    ];
  }

  /** Bounces and spam reports as a share of the mail sent in the last day, once enough was sent to judge. */
  private async mailRates(): Promise<Finding[]> {
    const since = new Date(this.now() - MAIL_WINDOW_MS);
    try {
      const counts = await this.prisma.emailEvent.groupBy({
        by: ['type'],
        where: {
          type: { in: ['sent', 'bounced', 'complained'] },
          occurred_at: { gte: since },
        },
        _count: { _all: true },
      });
      const count = (type: string) =>
        counts.find((row) => row.type === type)?._count._all ?? 0;
      const sent = count('sent');
      if (sent < MAIL_MIN_SENT)
        return [
          {
            kind: 'mail.bounces',
            firing: false,
            detail: 'are back under the limit.',
          },
          {
            kind: 'mail.complaints',
            firing: false,
            detail: 'are back under the limit.',
          },
        ];
      const bounced = count('bounced') / sent;
      const complained = count('complained') / sent;
      return [
        {
          kind: 'mail.bounces',
          firing: bounced >= BOUNCE_LIMIT,
          detail:
            bounced >= BOUNCE_LIMIT
              ? `are at ${percent(bounced)} of the ${sent} messages sent in the last day (the limit is ${percent(BOUNCE_LIMIT)}).`
              : `are back under ${percent(BOUNCE_LIMIT)}.`,
        },
        {
          kind: 'mail.complaints',
          firing: complained >= COMPLAINT_LIMIT,
          detail:
            complained >= COMPLAINT_LIMIT
              ? `are at ${percent(complained)} of the ${sent} messages sent in the last day (the limit is ${percent(COMPLAINT_LIMIT)}).`
              : `are back under ${percent(COMPLAINT_LIMIT)}.`,
        },
      ];
    } catch {
      return [];
    }
  }

  /** In production, the required settings that are missing, by name. */
  private missingSettings(): Finding | null {
    if (process.env.NODE_ENV !== 'production') return null;
    const read = (name: string) =>
      this.config.get<string>(name) ?? process.env[name];
    const missing = checkConfig(read, true)
      .filter((item) => item.problem)
      .map((item) => item.name);
    return {
      kind: 'config.missing',
      firing: missing.length > 0,
      detail: missing.length
        ? `are missing in production: ${missing.join(', ')}.`
        : 'are all set.',
    };
  }
}
