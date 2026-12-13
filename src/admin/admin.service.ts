import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '../../generated/prisma/client';
import { PlatformAiService } from '../ai/platform-ai.service';
import { EmbeddingsService } from '../ai/embeddings/embeddings.service';
import {
  AccessPolicyService,
  DEFAULT_ALLOWED_DOMAINS,
} from '../auth/access-policy.service';
import { decideMailDelivery } from '../common/email/mail-delivery';
import {
  DICTATION_CLIPS_MEASURE,
  DICTATION_SECONDS_MEASURE,
  PlanLimitsService,
} from '../common/plan-limits.service';
import { siteUrls } from '../common/site';
import { isRootAdmin } from '../common/root-admin.guard';
import { AlertsService } from '../alerts/alerts.service';
import {
  errorReportingOn,
  tracesSampleRate,
} from '../common/monitoring/error-reporting';
import { PrismaService } from '../prisma/prisma.service';
import { checkConfig } from './config-check';
import { checkServices } from './service-health';
import {
  LIVE_CHAT,
  LIVE_MESSAGE,
  LIVE_PROJECT,
  LIVE_RECORDING,
} from '../common/access/trash';

/**
 * What the operators' panel reads. The rule for everything in this file: accounts, counts, sizes, dates, and titles, never what people wrote. No query here selects a message's text, a panel's content, a PDF's text, pages, or highlights, a file's address, or a project's instructions. An operator can see that someone has twelve chats and what they are called, not what is in them.
 */

const DAY = 86_400_000;
const STARTED_AT = new Date();

const VERSION: string = (() => {
  try {
    return (
      (
        JSON.parse(
          readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
        ) as { version?: string }
      ).version ?? 'unknown'
    );
  } catch {
    return 'unknown';
  }
})();

const num = (value: unknown): number => {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value) || 0;
  if (value && typeof value === 'object' && 'toNumber' in value)
    return (value as { toNumber: () => number }).toNumber();
  return 0;
};

/** The first moment of the UTC day `days - 1` days ago, so a window of 30 days ends with today. */
function windowStart(days: number, now = Date.now()): Date {
  const start = new Date(now - (days - 1) * DAY);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

/** Every UTC day of the window as YYYY-MM-DD, oldest first. */
function daysOf(days: number, now = Date.now()): string[] {
  const start = windowStart(days, now).getTime();
  return Array.from({ length: days }, (_, i) =>
    new Date(start + i * DAY).toISOString().slice(0, 10),
  );
}

const PERSON_SORTS = {
  created: { created_at: 'desc' },
  name: { full_name: 'asc' },
  last_login: { last_login_at: 'desc' },
} as const;
export type PersonSort = keyof typeof PERSON_SORTS;
export const isPersonSort = (value: unknown): value is PersonSort =>
  typeof value === 'string' && value in PERSON_SORTS;

const sessionFields = {
  id: true,
  device_name: true,
  browser: true,
  os: true,
  ip_address: true,
  location: true,
  last_active: true,
  created_at: true,
} as const;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly platformAi: PlatformAiService,
    private readonly access: AccessPolicyService,
    private readonly plans: PlanLimitsService,
    /** How far people's passages are embedded, when an embeddings provider is set. */
    @Optional() private readonly embeddings?: EmbeddingsService,
    /** Whether alerts are set up, the last one sent, and the ones open now. */
    @Optional() private readonly alerts?: AlertsService,
  ) {}

  /** Counts per UTC day of rows in `table` (a fixed table name, never from a request) since the window's start. */
  private async perDay(
    table: 'messages' | 'chats',
    days: number,
    extra: Prisma.Sql = Prisma.empty,
  ) {
    const since = windowStart(days);
    const rows = await this.prisma.$queryRaw<{ day: string; n: bigint }[]>(
      Prisma.sql`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, count(*) AS n FROM ${Prisma.raw(`"${table}"`)} WHERE created_at >= ${since} ${extra} GROUP BY 1`,
    );
    return new Map(rows.map((r) => [r.day, num(r.n)]));
  }

  /** The numbers an operator checks first, each with where it comes from. */
  async overview() {
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * DAY);
    const activeSince = (since: Date) =>
      this.prisma.$queryRaw<
        { n: bigint }[]
      >`SELECT count(DISTINCT user_id) AS n FROM (SELECT user_id FROM user_sessions WHERE last_active >= ${since} UNION SELECT user_id FROM messages WHERE created_at >= ${since} AND user_id IS NOT NULL) AS active`;
    const since30 = windowStart(30, now);

    const [
      total,
      new7,
      active7,
      active30,
      plans,
      questions,
      replies,
      chats,
      usageByProvider,
      usageByPlan,
      usageBySource,
      files,
      pdfs,
      chatsTotal,
      messagesTotal,
      projectsTotal,
      pendingInvites,
      trashedChats,
      trashedProjects,
      pendingDeletions,
      failedDeletions,
      features,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.count({ where: { created_at: { gte: ago(7) } } }),
      activeSince(ago(7)),
      activeSince(ago(30)),
      this.prisma.user.groupBy({
        by: ['subscription_tier'],
        _count: { _all: true },
      }),
      this.perDay('messages', 30, Prisma.sql`AND role = 'user'`),
      this.perDay('messages', 30, Prisma.sql`AND role = 'assistant'`),
      // trash: chats started per day is history, trashed ones included.
      this.perDay('chats', 30),
      this.prisma.$queryRaw<
        {
          provider: string | null;
          calls: bigint;
          input: bigint | null;
          output: bigint | null;
        }[]
      >`SELECT provider, count(*) AS calls, sum(input_tokens) AS input, sum(output_tokens) AS output FROM ai_usage WHERE created_at >= ${since30} GROUP BY provider ORDER BY sum(input_tokens) + sum(output_tokens) DESC NULLS LAST`,
      this.prisma.$queryRaw<
        {
          plan: string | null;
          calls: bigint;
          input: bigint | null;
          output: bigint | null;
        }[]
      >`SELECT u.subscription_tier AS plan, count(*) AS calls, sum(a.input_tokens) AS input, sum(a.output_tokens) AS output FROM ai_usage a JOIN users u ON u.id = a.user_id WHERE a.created_at >= ${since30} GROUP BY u.subscription_tier`,
      this.prisma.$queryRaw<
        {
          source: string | null;
          calls: bigint;
          input: bigint | null;
          output: bigint | null;
        }[]
      >`SELECT key_source AS source, count(*) AS calls, sum(input_tokens) AS input, sum(output_tokens) AS output FROM ai_usage WHERE created_at >= ${since30} GROUP BY key_source`,
      this.prisma.file.aggregate({
        _count: { _all: true },
        _sum: { size: true },
      }),
      // trash: storage counts every stored paper, trashed ones included: their files are still in the bucket.
      this.prisma.pDF.aggregate({
        _count: { _all: true },
        _sum: { file_size: true },
      }),
      this.prisma.chat.count({ where: LIVE_CHAT }),
      this.prisma.message.count({
        where: { ...LIVE_MESSAGE, chat: LIVE_CHAT },
      }),
      this.prisma.project.count({ where: LIVE_PROJECT }),
      this.prisma.workspaceInvite.count({ where: { status: 'pending' } }),
      this.prisma.chat.count({ where: { deleted_at: { not: null } } }),
      this.prisma.project.count({ where: { deleted_at: { not: null } } }),
      this.prisma.storageDeletion.count({ where: { gave_up_at: null } }),
      this.prisma.storageDeletion.count({
        where: { gave_up_at: { not: null } },
      }),
      this.features(since30, now),
    ]);

    const tokenRow = (row: {
      calls: bigint;
      input: bigint | null;
      output: bigint | null;
    }) => ({
      calls: num(row.calls),
      input_tokens: num(row.input),
      output_tokens: num(row.output),
    });
    const byProvider = usageByProvider.map((row) => ({
      provider: row.provider ?? 'unknown',
      ...tokenRow(row),
    }));
    const filesBytes = num(files._sum.size);
    const pdfBytes = num(pdfs._sum.file_size);

    return {
      generated_at: new Date(now).toISOString(),
      people: {
        total,
        new_7d: new7,
        active_7d: num(active7[0]?.n),
        active_30d: num(active30[0]?.n),
      },
      plans: plans
        .map((row) => ({
          plan: row.subscription_tier,
          people: row._count._all,
        }))
        .sort((a, b) => b.people - a.people),
      content: {
        chats: chatsTotal,
        messages: messagesTotal,
        projects: projectsTotal,
        pending_invites: pendingInvites,
        // In the trash, not counted above; a chat in a trashed project counts with its project.
        in_trash: { chats: trashedChats, projects: trashedProjects },
      },
      activity: daysOf(30, now).map((day) => ({
        day,
        chats: chats.get(day) ?? 0,
        questions: questions.get(day) ?? 0,
        replies: replies.get(day) ?? 0,
      })),
      usage: {
        days: 30,
        totals: byProvider.reduce(
          (sum, row) => ({
            calls: sum.calls + row.calls,
            input_tokens: sum.input_tokens + row.input_tokens,
            output_tokens: sum.output_tokens + row.output_tokens,
          }),
          { calls: 0, input_tokens: 0, output_tokens: 0 },
        ),
        by_provider: byProvider,
        by_plan: usageByPlan.map((row) => ({
          plan: row.plan ?? 'unknown',
          ...tokenRow(row),
        })),
        by_source: usageBySource.map((row) => ({
          source: row.source ?? 'unknown',
          ...tokenRow(row),
        })),
      },
      storage: {
        files: { count: files._count._all, bytes: filesBytes },
        // trash: not a query, the storage totals read above.
        pdfs: { count: pdfs._count._all, bytes: pdfBytes },
        total_bytes: filesBytes + pdfBytes,
        // Stored objects real deletion could not remove: still being tried, and given up on (trash/storage-cleanup.service.ts).
        cleanup: { pending: pendingDeletions, failed: failedDeletions },
      },
      ...features,
    };
  }

  /** Recordings, connected accounts and what they link, dictation, and verified students, for the overview. Dictation is in the last 30 days (counted by day in plan_usage, plan-limits.service.ts); the rest is as it stands now. */
  private async features(since30: Date, now: number) {
    const [
      recordings,
      recordingsNew,
      recordingKinds,
      connections,
      linked,
      dictation,
      students,
      studentsEnding,
      studentsPending,
    ] = await Promise.all([
      this.prisma.recording.aggregate({
        where: LIVE_RECORDING,
        _count: { _all: true },
        _sum: { duration_ms: true, file_size: true },
      }),
      this.prisma.recording.count({
        where: { ...LIVE_RECORDING, created_at: { gte: since30 } },
      }),
      this.prisma.recording.groupBy({
        by: ['kind'],
        where: LIVE_RECORDING,
        _count: { _all: true },
      }),
      this.prisma.connection.groupBy({
        by: ['provider', 'status'],
        _count: { _all: true },
      }),
      this.prisma.linkedSource.count(),
      this.prisma.$queryRaw<
        { measure: string; total: bigint | null; people: bigint }[]
      >`SELECT measure, sum(used) AS total, count(DISTINCT user_id) AS people FROM plan_usage WHERE measure IN (${DICTATION_CLIPS_MEASURE}, ${DICTATION_SECONDS_MEASURE}) AND period >= ${since30} GROUP BY measure`,
      this.prisma.studentVerification.count({
        where: { status: 'verified', expires_at: { gt: new Date(now) } },
      }),
      this.prisma.studentVerification.count({
        where: {
          status: 'verified',
          expires_at: {
            gt: new Date(now),
            lte: new Date(now + 14 * DAY),
          },
        },
      }),
      this.prisma.studentVerification.count({
        where: { status: 'pending', started_at: { gte: new Date(now - DAY) } },
      }),
    ]);
    const providers = new Map<string, { active: number; reconnect: number }>();
    for (const row of connections ?? []) {
      const entry = providers.get(row.provider) ?? { active: 0, reconnect: 0 };
      if (row.status === 'active') entry.active += row._count._all;
      else entry.reconnect += row._count._all;
      providers.set(row.provider, entry);
    }
    const spoken = (measure: string) =>
      (dictation ?? []).find((row) => row.measure === measure);
    return {
      // trash: not a read; the recording numbers read above with LIVE_RECORDING.
      recordings: {
        count: recordings?._count._all ?? 0,
        new_30d: recordingsNew ?? 0,
        hours:
          Math.round((num(recordings?._sum.duration_ms) / 3_600_000) * 10) / 10,
        bytes: num(recordings?._sum.file_size),
        by_kind: (recordingKinds ?? []).map((row) => ({
          kind: row.kind,
          count: row._count._all,
        })),
      },
      connections: {
        accounts: [...providers.values()].reduce(
          (sum, entry) => sum + entry.active + entry.reconnect,
          0,
        ),
        by_provider: [...providers].map(([provider, entry]) => ({
          provider,
          ...entry,
        })),
        linked_sources: linked,
      },
      dictation: {
        days: 30,
        clips: num(spoken(DICTATION_CLIPS_MEASURE)?.total),
        minutes: Math.round(num(spoken(DICTATION_SECONDS_MEASURE)?.total) / 60),
        people: num(spoken(DICTATION_CLIPS_MEASURE)?.people),
      },
      students: {
        verified: students,
        ending_14d: studentsEnding,
        pending: studentsPending,
      },
    };
  }

  /** Each service the API depends on, checked from the server with a short deadline. */
  async health() {
    return {
      checked_at: new Date().toISOString(),
      services: await checkServices(this.prisma, this.config),
    };
  }

  /** People, newest first by default, searched by name, username, or address and filtered by plan. */
  async people(query: {
    q?: string;
    plan?: string;
    sort?: PersonSort;
    page: number;
    limit: number;
  }) {
    const q = query.q?.trim();
    const where: Prisma.UserWhereInput = {
      ...(q
        ? {
            OR: [
              { email: { contains: q, mode: 'insensitive' } },
              { username: { contains: q, mode: 'insensitive' } },
              { full_name: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.plan ? { subscription_tier: query.plan } : {}),
    };
    const [total, rows, plans] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: [PERSON_SORTS[query.sort ?? 'created'], { id: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          email: true,
          username: true,
          full_name: true,
          avatar_url: true,
          subscription_tier: true,
          subscription_status: true,
          created_at: true,
          last_login_at: true,
          suspended_at: true,
          admin_granted_at: true,
          security: { select: { two_factor_enabled: true } },
          sessions: {
            select: { last_active: true },
            orderBy: { last_active: 'desc' },
            take: 1,
          },
          _count: {
            select: {
              created_chats: true,
              created_projects: true,
              sessions: true,
            },
          },
        },
      }),
      this.prisma.user.groupBy({
        by: ['subscription_tier'],
        _count: { _all: true },
      }),
    ]);
    return {
      total,
      page: query.page,
      limit: query.limit,
      plans: plans.map((row) => ({
        plan: row.subscription_tier,
        people: row._count._all,
      })),
      people: rows.map((row) => ({
        id: row.id,
        email: row.email,
        username: row.username,
        full_name: row.full_name,
        avatar_url: row.avatar_url,
        plan: row.subscription_tier,
        status: row.subscription_status,
        created_at: row.created_at,
        last_login_at: row.last_login_at,
        last_active_at: row.sessions[0]?.last_active ?? null,
        two_factor_enabled: !!row.security?.two_factor_enabled,
        suspended: row.suspended_at !== null,
        administrator: row.admin_granted_at !== null,
        chats: row._count.created_chats,
        projects: row._count.created_projects,
        sessions: row._count.sessions,
      })),
    };
  }

  /** One person: profile, plan and billing (read only), sessions, two-factor state, usage, and their chats and projects as titles and counts. */
  async person(id: string) {
    const person = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
        subscription_tier: true,
        subscription_status: true,
        suspended_at: true,
        suspended_reason: true,
        suspended_by: true,
        admin_granted_at: true,
        admin_granted_by: true,
      },
    });
    if (!person) throw new NotFoundException('There is no such person.');
    const since30 = windowStart(30);

    const [
      billing,
      override,
      security,
      sessions,
      chats,
      projects,
      memberships,
      counts,
      usage30,
      monthly,
    ] = await Promise.all([
      this.prisma.userBilling.findUnique({
        where: { user_id: id },
        select: {
          plan_name: true,
          billing_cycle: true,
          amount: true,
          currency: true,
          next_billing_date: true,
          payment_method_brand: true,
          payment_method_last4: true,
          stripe_customer_id: true,
          stripe_subscription_id: true,
          created_at: true,
          updated_at: true,
          invoices: {
            select: {
              invoice_number: true,
              amount: true,
              currency: true,
              status: true,
              invoice_date: true,
              paid_date: true,
            },
            orderBy: { invoice_date: 'desc' },
            take: 12,
          },
        },
      }),
      this.prisma.planOverride
        .findUnique({ where: { user_id: id } })
        .catch(() => null),
      this.prisma.userSecurity.findUnique({
        where: { user_id: id },
        select: {
          two_factor_enabled: true,
          two_factor_secret: true,
          backup_codes: true,
          updated_at: true,
        },
      }),
      this.prisma.userSession.findMany({
        where: { user_id: id },
        select: sessionFields,
        orderBy: { last_active: 'desc' },
      }),
      this.prisma.chat.findMany({
        where: { created_by: id, ...LIVE_CHAT },
        select: {
          id: true,
          title: true,
          created_at: true,
          last_active_at: true,
          is_archived: true,
          total_messages_count: true,
          project: { select: { id: true, title: true } },
          _count: {
            // trash: a chat's own count of stored papers, trashed ones included (still stored).
            select: {
              messages: { where: LIVE_MESSAGE },
              pdfs: true,
              participants: true,
            },
          },
        },
        orderBy: { last_active_at: 'desc' },
        take: 100,
      }),
      this.prisma.project.findMany({
        where: { created_by: id, ...LIVE_PROJECT },
        select: {
          id: true,
          title: true,
          created_at: true,
          last_activity_at: true,
          is_archived: true,
          // trash: a project in use holds only chats in use; a chat trashed on its own leaves its project.
          _count: { select: { chats: true, members: true } },
        },
        orderBy: { last_activity_at: 'desc' },
        take: 100,
      }),
      this.prisma.projectMember.count({
        where: { user_id: id, status: 'active' },
      }),
      Promise.all([
        this.prisma.chat.count({ where: { created_by: id, ...LIVE_CHAT } }),
        this.prisma.project.count({
          where: { created_by: id, ...LIVE_PROJECT },
        }),
        this.prisma.message.count({
          where: { user_id: id, ...LIVE_MESSAGE },
        }),
        // trash: what the person stored, trashed papers included (their files are still kept).
        this.prisma.pDF.aggregate({
          where: { uploaded_by: id },
          _count: { _all: true },
          _sum: { file_size: true },
        }),
        this.prisma.file.aggregate({
          where: { uploaded_by: id },
          _count: { _all: true },
          _sum: { size: true },
        }),
        this.prisma.aiProviderKey.count({ where: { user_id: id } }),
      ]),
      this.prisma.aiUsage.aggregate({
        where: { user_id: id, created_at: { gte: since30 } },
        _count: { _all: true },
        _sum: { input_tokens: true, output_tokens: true },
      }),
      // This month's plan counts come from the plan-limits work (GET /usage/me's service); a server without its table answers without them.
      this.plans.usageFor(id).catch((error: unknown) => {
        this.logger.warn(
          `Monthly usage unavailable for the panel: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
        return null;
      }),
    ]);
    const [chatCount, projectCount, messageCount, pdfAgg, fileAgg, ownKeys] =
      counts;

    return {
      person: {
        ...person,
        plan: person.subscription_tier,
        status: person.subscription_status,
        root_admin: isRootAdmin(
          person.email,
          this.config.get<string>('ADMIN_EMAIL'),
        ),
      },
      suspension: person.suspended_at
        ? {
            at: person.suspended_at,
            reason: person.suspended_reason,
            by: person.suspended_by
              ? await this.personLabel(person.suspended_by)
              : null,
          }
        : null,
      billing: billing
        ? {
            plan_name: billing.plan_name,
            billing_cycle: billing.billing_cycle,
            amount: billing.amount === null ? null : num(billing.amount),
            currency: billing.currency,
            next_billing_date: billing.next_billing_date,
            payment_method_brand: billing.payment_method_brand,
            payment_method_last4: billing.payment_method_last4,
            has_stripe_customer: !!billing.stripe_customer_id,
            has_subscription: !!billing.stripe_subscription_id,
            updated_at: billing.updated_at,
            invoices: billing.invoices.map((invoice) => ({
              ...invoice,
              amount: num(invoice.amount),
            })),
          }
        : null,
      override: override
        ? {
            limits: override.limits,
            entitlements: override.entitlements,
            note: override.note,
            set_by: override.set_by,
            expires_at: override.expires_at,
            updated_at: override.updated_at,
          }
        : null,
      security: {
        two_factor_enabled: !!(
          security?.two_factor_enabled && security.two_factor_secret
        ),
        backup_codes_remaining: security?.backup_codes?.length ?? 0,
        updated_at: security?.updated_at ?? null,
      },
      sessions,
      usage: {
        last_30_days: {
          calls: usage30._count._all,
          input_tokens: num(usage30._sum.input_tokens),
          output_tokens: num(usage30._sum.output_tokens),
        },
        month: monthly,
        own_keys: ownKeys,
      },
      counts: {
        chats: chatCount,
        projects: projectCount,
        memberships,
        messages: messageCount,
        pdfs: pdfAgg._count._all,
        pdf_bytes: num(pdfAgg._sum.file_size),
        files: fileAgg._count._all,
        file_bytes: num(fileAgg._sum.size),
      },
      chats: chats.map((chat) => ({
        id: chat.id,
        title: chat.title,
        created_at: chat.created_at,
        last_active_at: chat.last_active_at,
        archived: chat.is_archived,
        messages: chat._count.messages,
        pdfs: chat._count.pdfs,
        participants: chat._count.participants,
        project: chat.project,
      })),
      projects: projects.map((project) => ({
        id: project.id,
        title: project.title,
        created_at: project.created_at,
        last_activity_at: project.last_activity_at,
        archived: project.is_archived,
        chats: project._count.chats,
        members: project._count.members,
      })),
    };
  }

  /** "Name <address>" for an account, so a refused change still names whom it was for; null when there is no such account. */
  async personLabel(id: string): Promise<string | null> {
    const person = await this.prisma.user
      .findUnique({ where: { id }, select: { full_name: true, email: true } })
      .catch(() => null);
    return person ? `${person.full_name} <${person.email}>` : null;
  }

  /** Who runs the panel: the root administrator (ADMIN_EMAIL, who cannot be removed) and everyone it granted the panel to, with who granted it and when. */
  async admins() {
    const rootEmail =
      this.config.get<string>('ADMIN_EMAIL')?.trim().toLowerCase() || null;
    const fields = {
      id: true,
      email: true,
      username: true,
      full_name: true,
      avatar_url: true,
      admin_granted_at: true,
      admin_granted_by: true,
    } as const;
    const [root, granted] = await Promise.all([
      rootEmail
        ? this.prisma.user.findFirst({
            where: { email: { equals: rootEmail, mode: 'insensitive' } },
            select: fields,
          })
        : Promise.resolve(null),
      this.prisma.user.findMany({
        where: { admin_granted_at: { not: null } },
        select: fields,
        orderBy: { admin_granted_at: 'asc' },
      }),
    ]);
    const labels = new Map<string, string | null>();
    for (const row of granted)
      if (row.admin_granted_by && !labels.has(row.admin_granted_by))
        labels.set(
          row.admin_granted_by,
          await this.personLabel(row.admin_granted_by),
        );
    return {
      root: root
        ? {
            id: root.id,
            email: root.email,
            username: root.username,
            full_name: root.full_name,
            avatar_url: root.avatar_url,
          }
        : rootEmail
          ? {
              id: null,
              email: rootEmail,
              username: null,
              full_name: null,
              avatar_url: null,
            }
          : null,
      admins: granted
        .filter((row) => !isRootAdmin(row.email, rootEmail))
        .map((row) => ({
          id: row.id,
          email: row.email,
          username: row.username,
          full_name: row.full_name,
          avatar_url: row.avatar_url,
          granted_at: row.admin_granted_at,
          granted_by: row.admin_granted_by
            ? (labels.get(row.admin_granted_by) ?? null)
            : null,
        })),
    };
  }

  /** Who may sign up and sign in, with the defaults it falls back to. */
  async accessState() {
    const policy = await this.access.policy();
    return {
      ...policy,
      default_domains: DEFAULT_ALLOWED_DOMAINS,
      admin_email:
        this.config.get<string>('ADMIN_EMAIL')?.trim().toLowerCase() || null,
    };
  }

  /** The platform's own model settings (the key as set or not set and its last four characters only) and the last `days` days of usage per day. */
  async assistant(days: number) {
    const state = await this.platformAi.state();
    const credentials = this.platformAi.credentials();
    const since = windowStart(days);
    const [byDay, byModel, fusion, embeddings] = await Promise.all([
      this.prisma.$queryRaw<
        {
          day: string;
          source: string | null;
          calls: bigint;
          input: bigint | null;
          output: bigint | null;
        }[]
      >`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, key_source AS source, count(*) AS calls, sum(input_tokens) AS input, sum(output_tokens) AS output FROM ai_usage WHERE created_at >= ${since} GROUP BY 1, 2`,
      this.prisma.$queryRaw<
        {
          provider: string | null;
          model: string | null;
          source: string | null;
          calls: bigint;
          failed: bigint;
          input: bigint | null;
          output: bigint | null;
          people: bigint;
        }[]
      >`SELECT provider, model, key_source AS source, count(*) AS calls, count(*) FILTER (WHERE NOT ok) AS failed, sum(input_tokens) AS input, sum(output_tokens) AS output, count(DISTINCT user_id) AS people FROM ai_usage WHERE created_at >= ${since} GROUP BY 1, 2, 3 ORDER BY sum(input_tokens) + sum(output_tokens) DESC NULLS LAST LIMIT 50`,
      // Calls made for fused answers, and how many answers they made, to show calls per fused answer.
      this.prisma.$queryRaw<
        { calls: bigint; answers: bigint }[]
      >`SELECT count(*) AS calls, count(DISTINCT fusion_message_id) AS answers FROM ai_usage WHERE created_at >= ${since} AND fusion_message_id IS NOT NULL`,
      this.embeddings?.progress().catch(() => null) ?? null,
    ]);
    const fusionCalls = num(fusion[0]?.calls);
    const fusedAnswers = num(fusion[0]?.answers);
    const days_ = daysOf(days).map((day) => {
      const rows = byDay.filter((row) => row.day === day);
      const pick = (source: string) =>
        rows
          .filter((row) => (row.source ?? 'unknown') === source)
          .reduce((sum, row) => sum + num(row.input) + num(row.output), 0);
      return {
        day,
        calls: rows.reduce((sum, row) => sum + num(row.calls), 0),
        input_tokens: rows.reduce((sum, row) => sum + num(row.input), 0),
        output_tokens: rows.reduce((sum, row) => sum + num(row.output), 0),
        platform_tokens: pick('platform'),
        own_tokens: pick('own'),
        local_tokens: pick('local'),
      };
    });
    return {
      platform: {
        ...state,
        key: credentials
          ? { set: true, last4: credentials.key.slice(-4) }
          : { set: false, last4: null },
        premium_model: this.platformAi.premiumModel(),
      },
      // The embeddings provider and how many passages carry its vectors; null when none is set.
      embeddings,
      days,
      fusion: {
        calls: fusionCalls,
        answers: fusedAnswers,
        calls_per_answer: fusedAnswers
          ? Math.round((fusionCalls / fusedAnswers) * 10) / 10
          : null,
      },
      by_day: days_,
      by_model: byModel.map((row) => ({
        provider: row.provider ?? 'unknown',
        model: row.model ?? 'unknown',
        source: row.source ?? 'unknown',
        calls: num(row.calls),
        failed: num(row.failed),
        input_tokens: num(row.input),
        output_tokens: num(row.output),
        people: num(row.people),
      })),
    };
  }

  /** Workspace invitations, pending first, with what they are for and who sent them. The invitee's address is shown; the invitation's link never is. */
  async invitations(status: 'pending' | 'all') {
    const rows = await this.prisma.workspaceInvite.findMany({
      where: status === 'pending' ? { status: 'pending' } : {},
      select: {
        id: true,
        resource_type: true,
        resource_id: true,
        email: true,
        status: true,
        expires_at: true,
        accepted_at: true,
        created_at: true,
        metadata: true,
        inviter: {
          select: { id: true, username: true, full_name: true, email: true },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 200,
    });
    const ids = (type: string) =>
      rows
        .filter((row) => row.resource_type === type)
        .map((row) => row.resource_id);
    // trash: titles for the history of invitations, whatever has happened to the chat or project since.
    const [projects, chats] = await Promise.all([
      this.prisma.project.findMany({
        where: { id: { in: ids('project') } },
        select: { id: true, title: true },
      }),
      // trash: titles for the history of invitations.
      this.prisma.chat.findMany({
        where: { id: { in: ids('chat') } },
        select: { id: true, title: true },
      }),
    ]);
    const titles = new Map(
      [...projects, ...chats].map((row) => [row.id, row.title]),
    );
    const now = Date.now();
    return {
      invitations: rows.map((row) => {
        const meta = (row.metadata ?? {}) as { role?: unknown };
        return {
          id: row.id,
          resource_type: row.resource_type,
          resource_id: row.resource_id,
          resource_title: titles.get(row.resource_id) ?? null,
          email: row.email,
          role: typeof meta.role === 'string' ? meta.role : null,
          status: row.status,
          expired:
            row.status === 'pending' &&
            !!row.expires_at &&
            row.expires_at.getTime() < now,
          expires_at: row.expires_at,
          accepted_at: row.accepted_at,
          created_at: row.created_at,
          inviter: row.inviter,
        };
      }),
    };
  }

  /** Whether mail is set up, and what would happen to a message to the administrator's own address. Never the key. */
  mail(adminEmail: string) {
    const read = (name: string) => this.config.get<string>(name)?.trim() || '';
    const environment = read('NODE_ENV') || 'development';
    const delivery = decideMailDelivery(
      {
        nodeEnv: environment,
        hasApiKey: !!read('RESEND_API_KEY'),
      },
      adminEmail,
    );
    return {
      configured: !!read('RESEND_API_KEY'),
      provider: 'Resend',
      from:
        read('EMAIL_FROM') ||
        read('RESEND_FROM_EMAIL') ||
        'Axya <noreply@axya.org>',
      environment,
      admin_email: adminEmail,
      delivery,
    };
  }

  /** The audit log, newest first, filtered by actor (an id, or part of an address), action (a prefix), outcome, and dates. */
  async audit(query: {
    actor?: string;
    action?: string;
    outcome?: string;
    from?: Date;
    to?: Date;
    page: number;
    limit: number;
  }) {
    const actor = query.actor?.trim().toLowerCase();
    const where: Prisma.AuditLogWhereInput = {
      ...(actor
        ? /^[0-9a-f-]{36}$/.test(actor)
          ? { user_id: actor }
          : { metadata: { path: ['actor_email'], string_contains: actor } }
        : {}),
      ...(query.action ? { action: { startsWith: query.action } } : {}),
      ...(query.outcome ? { status: query.outcome } : {}),
      ...(query.from || query.to
        ? {
            timestamp: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lt: query.to } : {}),
            },
          }
        : {}),
    };
    const [total, rows, actions] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.auditLog.groupBy({
        by: ['action'],
        _count: { _all: true },
        orderBy: { action: 'asc' },
      }),
    ]);
    return {
      total,
      page: query.page,
      limit: query.limit,
      actions: actions.map((row) => ({
        action: row.action,
        count: row._count._all,
      })),
      entries: rows.map((row) => {
        const meta = (row.metadata ?? {}) as Record<string, unknown>;
        return {
          id: row.id,
          at: row.timestamp,
          action: row.action,
          outcome: row.status,
          risk: row.risk_level,
          actor: row.user_id
            ? {
                id: row.user_id,
                email:
                  typeof meta.actor_email === 'string'
                    ? meta.actor_email
                    : null,
              }
            : null,
          target: {
            type: row.resource,
            id: row.resource_id,
            label:
              typeof meta.target_label === 'string' ? meta.target_label : null,
          },
          before: meta.before ?? null,
          after: meta.after ?? null,
          details: meta.details ?? null,
          reason: typeof meta.reason === 'string' ? meta.reason : null,
          ip_address: row.ip_address,
          user_agent: row.user_agent,
        };
      }),
    };
  }

  /** What the server knows about itself, and its configuration as names that are set or missing. */
  async system() {
    const read = (name: string) =>
      this.config.get<string>(name) ?? process.env[name];
    const environment = read('NODE_ENV') || 'development';
    const urls = siteUrls();
    const memory = process.memoryUsage();
    const commit = read('RAILWAY_GIT_COMMIT_SHA')?.trim();
    return {
      api: {
        version: VERSION,
        node: process.version,
        environment,
        started_at: STARTED_AT.toISOString(),
        uptime_seconds: Math.round(process.uptime()),
        memory: {
          rss_bytes: memory.rss,
          heap_used_bytes: memory.heapUsed,
          heap_total_bytes: memory.heapTotal,
        },
      },
      build: {
        commit: commit ? commit.slice(0, 12) : null,
        branch: read('RAILWAY_GIT_BRANCH')?.trim() || null,
        deployment: read('RAILWAY_DEPLOYMENT_ID')?.trim() || null,
        platform_environment: read('RAILWAY_ENVIRONMENT_NAME')?.trim() || null,
      },
      config: checkConfig(read, environment === 'production'),
      links: {
        metrics: `${urls.api}/metrics`,
        metrics_protected: !!read('METRICS_TOKEN')?.trim(),
        status: `https://status.${urls.domain}`,
        site: urls.frontend,
        api: urls.api,
      },
      monitoring: {
        error_reporting: {
          configured: errorReportingOn({ SENTRY_DSN: read('SENTRY_DSN') }),
          traces_sample_rate: tracesSampleRate(
            read('SENTRY_TRACES_SAMPLE_RATE'),
          ),
        },
        alerts: this.alerts ? await this.alerts.status() : null,
      },
    };
  }
}
