/**
 * Keeps the plan limits on the server: reads what a person's plan allows (plan-limits.ts, plus their override), counts this month's use in `plan_usage`, and refuses with 402 `code: "plan_limit"` and a sentence the page can show. Counting is one conditional UPDATE (`used <= limit - amount`), so two requests at once cannot both take the last message, on one server or several. It needs only Prisma, so a service that has none injected makes its own (`new PlanLimitsService(prisma)`).
 */
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  ENTITLEMENTS,
  HARD_LIMITS,
  MEASURE_LIMIT,
  MONTHLY_MEASURES,
  PLAN_TABLE,
  allowanceFor,
  dayAndMonth,
  listPlans,
  monthStart,
  nextMonthStart,
  plansWith,
  sizeInWords,
  uploadLimit,
  type Entitlement,
  type MonthlyMeasure,
  type PlanAllowance,
} from './plan-limits';
import type { Plan } from './plans';

/** The body of every plan refusal. `measure` is a limit or an entitlement name; `limit`, `used`, and `resets_at` are null where they do not apply (an entitlement, or a per-upload limit). */
export interface PlanLimitBody {
  statusCode: 402;
  code: 'plan_limit';
  measure: string;
  plan: Plan;
  plan_name: string;
  limit: number | null;
  used: number | null;
  /** How much the refused request asked for (files in the upload, bytes of the file, seconds of video). */
  requested: number | null;
  resets_at: string | null;
  /** Whether a higher plan would allow it. */
  upgrade: boolean;
  /** Seconds until the request could pass without upgrading, when that is soon (the upload burst). */
  retry_after: number | null;
  message: string;
}

export class PlanLimitException extends HttpException {
  constructor(readonly body: PlanLimitBody) {
    super(body, HttpStatus.PAYMENT_REQUIRED);
  }
}

/** A count taken for a request, so it can be given back when the request stops before the thing it counted happened. */
export interface UsageTicket {
  userId: string;
  measure: MonthlyMeasure;
  period: Date;
  amount: number;
}

const NOUN: Record<'messages' | 'audio_recordings', [string, string]> = {
  messages: ['message', 'messages'],
  audio_recordings: ['audio recording', 'audio recordings'],
};

function minutesInWords(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

const higherPlanRaises = (
  plan: Plan,
  test: (allowance: PlanAllowance) => boolean,
) => {
  const order: Plan[] = ['free', 'pro', 'max', 'ultra'];
  const at = order.indexOf(plan);
  return at >= 0 && order.slice(at + 1).some((p) => test(PLAN_TABLE[p]));
};

/** How many files one person may start uploading in this window, per server; a burst of uploads is one upload. */
const BURST_MS = 60_000;

/** The most one person may be given upload addresses for in a day (UTC), in megabytes, whatever the plan: 10 GB. Counted when the address is issued, in `plan_usage` under the measure below with the day as its period, so files uploaded and never recorded (which no storage total sees) are held to it too, on every server copy. A ceiling against abuse; change it here. */
export const DAILY_UPLOAD_MEGABYTES = 10 * 1024;
export const UPLOAD_ISSUED_MEASURE = 'upload_megabytes_issued';

/** Web searches one person may make in a day (UTC) while the assistant answers on their own model key: the search runs on Axya's search key, and nothing else counts it (on Axya's model keys each search is part of a counted message). Counted in `plan_usage` under the measure below with the day as its period, on every copy. Change it here. */
export const OWN_KEY_WEB_SEARCHES_PER_DAY = 60;
export const OWN_KEY_SEARCH_MEASURE = 'web_searches_own_key';

/** Dictation, free on every plan and limited only by rate: the clips transcribed and their seconds, recorded by day for the panel's numbers and never limited. */
export const DICTATION_CLIPS_MEASURE = 'dictation_clips';
export const DICTATION_SECONDS_MEASURE = 'dictation_seconds';

/** Measures counted by day rather than by month, outside the plan table. */
type DailyMeasure =
  | typeof UPLOAD_ISSUED_MEASURE
  | typeof OWN_KEY_SEARCH_MEASURE
  | typeof DICTATION_CLIPS_MEASURE
  | typeof DICTATION_SECONDS_MEASURE;

/** Hears every count of a measure the plan limits, refused or not, so a person near or at a limit can be told (notifications/notification-triggers.service.ts binds it). A static hook because several services make their own instance of this one. Must not throw or wait. */
export type PlanCountObserver = (event: {
  userId: string;
  measure: MonthlyMeasure;
  limit: number;
  refused: boolean;
}) => void;

@Injectable()
export class PlanLimitsService {
  static observer: PlanCountObserver | null = null;

  /** Upload starts in the last minute, by person, on this server. */
  private readonly bursts = new Map<string, number[]>();
  /** The clock, replaced in tests to cross a month. */
  now: () => Date = () => new Date();

  constructor(private readonly prisma: PrismaService) {}

  /** What this person may do now. A missing account gets Free's allowance. */
  async allowance(userId: string) {
    const [user, override] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { subscription_tier: true, subscription_status: true },
      }),
      this.prisma.planOverride.findUnique({ where: { user_id: userId } }),
    ]);
    return allowanceFor(
      user?.subscription_tier,
      user?.subscription_status,
      override,
      this.now(),
    );
  }

  /** Adds `amount` to a monthly measure if that keeps it within `limit` (null: always), in one conditional UPDATE; creates the month's row when there is none. Returns whether it was counted and the count before. */
  async count(
    userId: string,
    measure: MonthlyMeasure | DailyMeasure,
    amount: number,
    limit: number | null,
    period = monthStart(this.now()),
  ): Promise<{ ok: boolean; used: number }> {
    const key = { user_id: userId, measure, period };
    for (let attempt = 0; attempt < 3; attempt++) {
      const updated = await this.prisma.planUsage.updateMany({
        where: limit === null ? key : { ...key, used: { lte: limit - amount } },
        data: { used: { increment: amount } },
      });
      if (updated?.count) return { ok: true, used: -1 };
      const row = await this.prisma.planUsage.findUnique({
        where: { user_id_measure_period: key },
        select: { used: true },
      });
      if (row) return { ok: false, used: row.used };
      if (limit !== null && amount > limit) return { ok: false, used: 0 };
      try {
        await this.prisma.planUsage.create({ data: { ...key, used: amount } });
        return { ok: true, used: 0 };
      } catch (err) {
        // Another request made the month's row first; count against it.
        if ((err as { code?: string }).code !== 'P2002') throw err;
      }
    }
    throw new Error('The month’s usage row could not be written.');
  }

  /** Gives back a count taken for a request that stopped before it was used. Never below zero. */
  async give(ticket: UsageTicket | null | undefined): Promise<void> {
    if (!ticket) return;
    await this.prisma.planUsage.updateMany({
      where: {
        user_id: ticket.userId,
        measure: ticket.measure,
        period: ticket.period,
        used: { gte: ticket.amount },
      },
      data: { used: { decrement: ticket.amount } },
    });
  }

  /** Takes `amount` of a monthly measure against the person's plan, or throws 402 with the sentence for it. A measure the plan does not limit is only recorded. */
  async take(
    userId: string,
    measure: MonthlyMeasure,
    amount = 1,
  ): Promise<UsageTicket> {
    const allowance = await this.allowance(userId);
    const limitName = MEASURE_LIMIT[measure];
    const limit = limitName ? allowance.limits[limitName] : null;
    const period = monthStart(this.now());
    const result = await this.count(userId, measure, amount, limit, period);
    if (limit !== null)
      try {
        PlanLimitsService.observer?.({
          userId,
          measure,
          limit,
          refused: !result.ok,
        });
      } catch {
        // A notification must never fail the count.
      }
    if (!result.ok)
      throw new PlanLimitException(
        this.monthlyRefusal(allowance, measure, limit!, result.used, amount),
      );
    return { userId, measure, period, amount };
  }

  /** Counts one question the assistant is about to answer: against the monthly messages on Axya's keys or the local test model, or recorded only when the person's own key pays. */
  takeMessage(userId: string, source: 'own' | 'platform' | 'local') {
    return this.take(
      userId,
      source === 'own' ? 'messages_own_key' : 'messages',
      1,
    );
  }

  private monthlyRefusal(
    allowance: PlanAllowance,
    measure: MonthlyMeasure,
    limit: number,
    used: number,
    amount: number,
  ): PlanLimitBody {
    const resets = nextMonthStart(this.now());
    const limitName = MEASURE_LIMIT[measure]!;
    const upgrade = higherPlanRaises(allowance.plan, (a) => {
      const higher = a.limits[limitName];
      return higher === null || higher > limit;
    });
    const tail = `${upgrade ? `They reset on ${dayAndMonth(resets)}, or upgrade for more.` : `They reset on ${dayAndMonth(resets)}.`}`;
    let message: string;
    if (measure === 'video_seconds') {
      const left = Math.max(0, limit - used);
      message = `This needs ${minutesInWords(amount)} of video analysis, and the ${allowance.name} plan has ${minutesInWords(left)} left this month. ${tail.replace('They reset', 'It resets')}`;
    } else {
      const [one, many] = NOUN[measure as 'messages' | 'audio_recordings'] ?? [
        measure,
        measure,
      ];
      message = `You have used ${limit === 1 ? `your 1 ${one}` : `all ${limit.toLocaleString('en-US')} ${many}`} on the ${allowance.name} plan this month. ${tail}`;
    }
    return {
      statusCode: 402,
      code: 'plan_limit',
      measure: limitName,
      plan: allowance.plan,
      plan_name: allowance.name,
      limit,
      used: Math.min(used, limit),
      requested: amount,
      resets_at: resets.toISOString(),
      upgrade,
      retry_after: null,
      message,
    };
  }

  /** Throws 402 unless the person's plan includes `entitlement`. `owner` names whose plan it is when it is not the caller's (a project's owner). */
  async assertEntitled(
    userId: string,
    entitlement: Entitlement,
    context: { owner?: string; action?: string } = {},
  ): Promise<void> {
    const allowance = await this.allowance(userId);
    if (allowance.entitlements[entitlement]) return;
    const plans = plansWith(entitlement);
    const [feature, verb] = FEATURE[entitlement];
    const which = `${listPlans(plans)} ${plans.length === 1 ? 'plan' : 'plans'}`;
    const next = context.owner
      ? `${context.owner} is on the ${allowance.name} plan; ask them to upgrade.`
      : (context.action ?? 'Upgrade to use it.');
    throw new PlanLimitException({
      statusCode: 402,
      code: 'plan_limit',
      measure: entitlement,
      plan: allowance.plan,
      plan_name: allowance.name,
      limit: null,
      used: null,
      requested: null,
      resets_at: null,
      upgrade: !context.owner && plans.length > 0,
      retry_after: null,
      message: `${feature} ${verb} with the ${which}. ${next}`,
    });
  }

  /** Checks one file of an upload against the person's plan before anything is stored: its size, how many files the upload holds (`batch`, as the page says), and how many files they started in the last minute (so a page that says less is still held to it). Throws 402 with the sentence. */
  async assertUpload(
    userId: string,
    file: { bytes: number; batch?: number },
  ): Promise<void> {
    const allowance = await this.allowance(userId);
    this.checkSize(allowance, file.bytes);
    const files = uploadLimit(allowance.limits, 'files_per_upload');
    const many = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
    if (file.batch && file.batch > files.limit)
      throw new PlanLimitException({
        ...this.uploadBase(
          allowance,
          'files_per_upload',
          files.limit,
          file.batch,
        ),
        upgrade: !files.ceiling,
        message: `The ${files.ceiling ? 'most Axya takes' : `${allowance.name} plan uploads`} ${files.ceiling ? `in one upload is ${many(files.limit)}` : `up to ${many(files.limit)} at a time`}, and this upload has ${file.batch}. Upload them in smaller groups${files.ceiling ? '.' : ', or upgrade for more.'}`,
      });
    const now = this.now().getTime();
    const recent = (this.bursts.get(userId) ?? []).filter(
      (t) => t > now - BURST_MS,
    );
    if (recent.length >= files.limit) {
      const retry = Math.max(1, Math.ceil((recent[0] + BURST_MS - now) / 1000));
      this.bursts.set(userId, recent);
      throw new PlanLimitException({
        ...this.uploadBase(
          allowance,
          'files_per_upload',
          files.limit,
          recent.length + 1,
        ),
        upgrade: !files.ceiling,
        retry_after: retry,
        message: `The ${allowance.name} plan uploads up to ${many(files.limit)} at a time. Wait ${retry} ${retry === 1 ? 'second' : 'seconds'} before the next${files.ceiling ? '.' : ', or upgrade for more.'}`,
      });
    }
    recent.push(now);
    this.bursts.set(userId, recent);
    if (this.bursts.size > 10_000)
      for (const [id, times] of this.bursts)
        if (!times.some((t) => t > now - BURST_MS)) this.bursts.delete(id);
  }

  /** Counts an upload address for `bytes` against the day's DAILY_UPLOAD_MEGABYTES, or throws 429 `code: "rate_limited"` with the seconds until midnight UTC. */
  async countIssuedUpload(userId: string, bytes: number): Promise<void> {
    const megabytes = Math.max(1, Math.ceil(bytes / (1024 * 1024)));
    const { ok, retry } = await this.countToday(
      userId,
      UPLOAD_ISSUED_MEASURE,
      megabytes,
      DAILY_UPLOAD_MEGABYTES,
    );
    if (ok) return;
    throw new HttpException(
      {
        statusCode: 429,
        code: 'rate_limited',
        retry_after: retry,
        message: `You have uploaded the most Axya takes from one person in a day (${sizeInWords(DAILY_UPLOAD_MEGABYTES * 1024 * 1024)}). Try again tomorrow.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Takes one of today's OWN_KEY_WEB_SEARCHES_PER_DAY; false when they are used up. */
  async takeOwnKeySearch(userId: string): Promise<boolean> {
    return (
      await this.countToday(
        userId,
        OWN_KEY_SEARCH_MEASURE,
        1,
        OWN_KEY_WEB_SEARCHES_PER_DAY,
      )
    ).ok;
  }

  /** Records one dictated clip and its length for today; never refuses. */
  async countDictation(
    userId: string,
    durationMs: number | null,
  ): Promise<void> {
    const now = this.now();
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    await this.count(userId, DICTATION_CLIPS_MEASURE, 1, null, day);
    const seconds = Math.round(Math.max(0, durationMs ?? 0) / 1000);
    if (seconds > 0)
      await this.count(userId, DICTATION_SECONDS_MEASURE, seconds, null, day);
  }

  /** Counts `amount` of a daily measure within `limit`, with the seconds until midnight UTC. */
  private async countToday(
    userId: string,
    measure: DailyMeasure,
    amount: number,
    limit: number,
  ): Promise<{ ok: boolean; retry: number }> {
    const now = this.now();
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const { ok } = await this.count(userId, measure, amount, limit, day);
    const retry = Math.max(
      1,
      Math.ceil((day.getTime() + 86_400_000 - now.getTime()) / 1000),
    );
    return { ok, retry };
  }

  /** Throws 402 when one file is larger than the person's plan uploads; for recording a file already uploaded (POST /pdfs). */
  async assertFileSize(userId: string, bytes: number): Promise<void> {
    this.checkSize(await this.allowance(userId), bytes);
  }

  private checkSize(allowance: PlanAllowance, bytes: number): void {
    const size = uploadLimit(allowance.limits, 'upload_bytes');
    if (bytes > size.limit)
      throw new PlanLimitException({
        ...this.uploadBase(allowance, 'upload_bytes', size.limit, bytes),
        upgrade: !size.ceiling,
        message: size.ceiling
          ? `This file is ${sizeInWords(bytes)}, and Axya stores files of up to ${sizeInWords(size.limit)}.`
          : `This file is ${sizeInWords(bytes)}, and the ${allowance.name} plan uploads files of up to ${sizeInWords(size.limit)}. Upgrade for larger files.`,
      });
  }

  private uploadBase(
    allowance: PlanAllowance,
    measure: string,
    limit: number,
    requested: number,
  ): Omit<PlanLimitBody, 'upgrade' | 'message'> {
    return {
      statusCode: 402,
      code: 'plan_limit',
      measure,
      plan: allowance.plan,
      plan_name: allowance.name,
      limit,
      used: null,
      requested,
      resets_at: null,
      retry_after: null,
    };
  }

  /** The most pages the server reads from a PDF this person uploaded, and the largest file it reads: the plan's limits under the hard ceiling. */
  async readingLimits(userId: string) {
    const allowance = await this.allowance(userId);
    return {
      plan: allowance.name,
      pages: uploadLimit(allowance.limits, 'upload_pages'),
      bytes: uploadLimit(allowance.limits, 'upload_bytes'),
    };
  }

  /** `GET /usage/me`: the plan, this month's count of each measure against its limit, when they reset, the per-upload limits, the hard ceiling, and the entitlements. */
  async usageFor(userId: string) {
    const now = this.now();
    const period = monthStart(now);
    const [allowance, user, rows] = await Promise.all([
      this.allowance(userId),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { subscription_tier: true, subscription_status: true },
      }),
      this.prisma.planUsage.findMany({
        where: { user_id: userId, period },
        select: { measure: true, used: true },
      }),
    ]);
    const used = new Map<string, number>(
      (rows ?? []).map((r: { measure: string; used: number }) => [
        r.measure,
        r.used,
      ]),
    );
    const measures = Object.fromEntries(
      MONTHLY_MEASURES.map((measure) => {
        const name = MEASURE_LIMIT[measure];
        const limit = name ? allowance.limits[name] : null;
        const count = used.get(measure) ?? 0;
        return [
          measure,
          {
            used: count,
            limit,
            remaining: limit === null ? null : Math.max(0, limit - count),
          },
        ];
      }),
    );
    return {
      plan: allowance.plan,
      plan_name: allowance.name,
      tier: user?.subscription_tier ?? 'free',
      status: user?.subscription_status ?? 'active',
      overridden: allowance.overridden,
      period: {
        start: period.toISOString(),
        resets_at: nextMonthStart(now).toISOString(),
      },
      measures,
      limits: allowance.limits,
      hard_limits: { ...HARD_LIMITS },
      entitlements: Object.fromEntries(
        ENTITLEMENTS.map((name) => [name, allowance.entitlements[name]]),
      ),
    };
  }
}

/** Each entitlement as the subject of a sentence, with its verb. */
const FEATURE: Record<Entitlement, [string, string]> = {
  tools: ['The Graph and Whiteboard panels and Manim', 'come'],
  texer: ['TeXeR access', 'comes'],
  connections: [
    'Connections to GitHub, Google Drive, Dropbox, OneDrive, and Zotero',
    'come',
  ],
  team_members: ['Adding team members', 'comes'],
  collaboration: ['Sharing a chat and editing together', 'comes'],
  premium_models: ['Premium models', 'come'],
  fusion_models: ['Fusion models', 'come'],
};
