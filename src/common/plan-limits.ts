/**
 * What each plan allows, in one place: the owner's pricing table as numbers and switches, with null meaning unlimited. Pure (no Nest, no Prisma, no imports but plans.ts), so the server enforces it, `GET /billing/limits` serves it, and the frontend's test reads this file to check its pricing table has not drifted. Enterprise is arranged by hand: unlimited and every entitlement, unless the account's override says otherwise. Every limit, unlimited or not, stays under HARD_LIMITS, what the server can store and read at all.
 */
import type { Plan } from './plans';

export const PLAN_IDS = ['free', 'pro', 'max', 'ultra', 'enterprise'] as const;

/** The limits a plan sets. Monthly ones reset on the first of each month (UTC); the upload ones apply to each upload. */
export interface PlanLimits {
  /** Questions answered by the assistant on Axya's keys each month. */
  messages: number | null;
  /** Files in one upload. */
  files_per_upload: number | null;
  /** The largest file, in bytes. */
  upload_bytes: number | null;
  /** The most pages read from one PDF. */
  upload_pages: number | null;
  /** Audio recordings each month. */
  audio_recordings: number | null;
  /** Video analysed each month, in seconds. */
  video_seconds: number | null;
}
export type LimitName = keyof PlanLimits;

/** The features a plan turns on. `tools` is the pricing table's "Desmos, whiteboard, and Manim" (the chat's Graph and Whiteboard panels, and Manim); `texer` is TeXeR access; `connections` is GitHub, Google Drive, Dropbox, OneDrive, and Zotero; `team_members` is adding people to a project; `collaboration` is collaborative editing and chat (adding people to a chat); `premium_models` and `fusion_models` are the model tiers. */
export const ENTITLEMENTS = [
  'tools',
  'texer',
  'connections',
  'team_members',
  'collaboration',
  'premium_models',
  'fusion_models',
] as const;
export type Entitlement = (typeof ENTITLEMENTS)[number];
export type Entitlements = Record<Entitlement, boolean>;

/** The measures counted each month. `messages` is limited by the plan; `messages_own_key` (answers on the person's own provider key) and `files_uploaded` are recorded only. */
export const MONTHLY_MEASURES = [
  'messages',
  'messages_own_key',
  'files_uploaded',
  'audio_recordings',
  'video_seconds',
] as const;
export type MonthlyMeasure = (typeof MONTHLY_MEASURES)[number];

/** Which plan limit a monthly measure is counted against; null for one that is only recorded. */
export const MEASURE_LIMIT: Record<MonthlyMeasure, LimitName | null> = {
  messages: 'messages',
  messages_own_key: null,
  files_uploaded: null,
  audio_recordings: 'audio_recordings',
  video_seconds: 'video_seconds',
};

const MB = 1024 * 1024;
const HOUR = 3600;

/** What the server can store and read for anyone, unlimited plans included: a file of at most 200 MB, at most 20,000 pages read from it, at most 100 files in one upload. */
export const HARD_LIMITS = {
  upload_bytes: 200 * MB,
  upload_pages: 20_000,
  files_per_upload: 100,
} as const;

const none: Entitlements = {
  tools: false,
  texer: false,
  connections: false,
  team_members: false,
  collaboration: false,
  premium_models: false,
  fusion_models: false,
};
const all: Entitlements = Object.fromEntries(
  ENTITLEMENTS.map((name) => [name, true]),
) as Entitlements;

export interface PlanAllowance {
  plan: Plan;
  name: string;
  limits: PlanLimits;
  entitlements: Entitlements;
}

/** The owner's pricing table (frontend/lib/axya/Plans.ts shows the same numbers; its test reads this table). */
export const PLAN_TABLE: Record<Plan, PlanAllowance> = {
  free: {
    plan: 'free',
    name: 'Free',
    limits: {
      messages: 10,
      files_per_upload: 2,
      upload_bytes: 10 * MB,
      upload_pages: 50,
      audio_recordings: 3,
      video_seconds: 60,
    },
    entitlements: { ...none },
  },
  pro: {
    plan: 'pro',
    name: 'Pro',
    limits: {
      messages: 500,
      files_per_upload: 10,
      upload_bytes: 50 * MB,
      upload_pages: 1_000,
      audio_recordings: 100,
      video_seconds: 10 * HOUR,
    },
    entitlements: { ...none, tools: true, texer: true },
  },
  max: {
    plan: 'max',
    name: 'Max',
    limits: {
      messages: 2_000,
      files_per_upload: 30,
      upload_bytes: 150 * MB,
      upload_pages: 10_000,
      audio_recordings: 400,
      video_seconds: 50 * HOUR,
    },
    entitlements: {
      ...none,
      tools: true,
      texer: true,
      connections: true,
      team_members: true,
      premium_models: true,
    },
  },
  ultra: {
    plan: 'ultra',
    name: 'Ultra',
    limits: {
      messages: null,
      files_per_upload: null,
      upload_bytes: null,
      upload_pages: null,
      audio_recordings: null,
      video_seconds: null,
    },
    entitlements: { ...all },
  },
  enterprise: {
    plan: 'enterprise',
    name: 'Enterprise',
    limits: {
      messages: null,
      files_per_upload: null,
      upload_bytes: null,
      upload_pages: null,
      audio_recordings: null,
      video_seconds: null,
    },
    entitlements: { ...all },
  },
};

/** Subscription states in which a paid plan counts: active, trialing, or cancelling (cancelled at the end of the paid period, which it keeps until then). Paused, past due, a failed payment, or cancelled fall back to Free. */
export const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'trialing',
  'cancelling',
]);

const isPlan = (value: string): value is Plan =>
  (PLAN_IDS as readonly string[]).includes(value);

/** The plan a person's allowance comes from: their tier while its subscription is live, otherwise Free. Free never lapses. */
export function effectivePlan(
  tier: string | null | undefined,
  status: string | null | undefined,
): Plan {
  const plan = (tier ?? 'free').trim().toLowerCase();
  if (!isPlan(plan) || plan === 'free') return 'free';
  return LIVE_STATUSES.has((status ?? 'active').trim().toLowerCase())
    ? plan
    : 'free';
}

/** An account's override as stored: only the keys that differ, with an optional end. */
export interface PlanOverrideInput {
  limits?: unknown;
  entitlements?: unknown;
  expires_at?: Date | string | null;
}

/** The number an upload is checked against: the plan's limit under the hard ceiling, and whether the ceiling is what binds (so upgrading would not help). */
export function uploadLimit(
  limits: PlanLimits,
  name: keyof typeof HARD_LIMITS,
): { limit: number; ceiling: boolean } {
  const ceiling = HARD_LIMITS[name];
  const value = limits[name];
  return value === null || value >= ceiling
    ? { limit: ceiling, ceiling: true }
    : { limit: value, ceiling: false };
}

/** What this person may do: their effective plan's limits and entitlements, changed by an override that has not ended. A null limit is unlimited by the plan; uploads still stay under HARD_LIMITS (see uploadLimit). */
export function allowanceFor(
  tier: string | null | undefined,
  status: string | null | undefined,
  override?: PlanOverrideInput | null,
  now: Date = new Date(),
): PlanAllowance & { overridden: boolean } {
  const base = PLAN_TABLE[effectivePlan(tier, status)];
  const limits: PlanLimits = { ...base.limits };
  const entitlements: Entitlements = { ...base.entitlements };
  let overridden = false;
  const ends = override?.expires_at ? new Date(override.expires_at) : null;
  if (override && !(ends && ends.getTime() <= now.getTime())) {
    const l = (override.limits ?? {}) as Record<string, unknown>;
    for (const name of Object.keys(limits) as LimitName[]) {
      if (!(name in l)) continue;
      const value = l[name];
      if (value === null) limits[name] = null;
      else if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0
      )
        limits[name] = Math.floor(value);
      else continue;
      overridden = true;
    }
    const e = (override.entitlements ?? {}) as Record<string, unknown>;
    for (const name of ENTITLEMENTS)
      if (typeof e[name] === 'boolean') {
        entitlements[name] = e[name];
        overridden = true;
      }
  }
  return { ...base, limits, entitlements, overridden };
}

/** The first day of the month `at` falls in, at midnight UTC: the `period` monthly counts are kept under. */
export function monthStart(at: Date = new Date()): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

/** When this month's counts reset: the first day of the next month, at midnight UTC. */
export function nextMonthStart(at: Date = new Date()): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

/** The plans that include an entitlement, in order, for a sentence such as "comes with the Max and Ultra plans". Enterprise is left out: it is arranged by hand. */
export function plansWith(entitlement: Entitlement): Plan[] {
  return (['free', 'pro', 'max', 'ultra'] as const).filter(
    (plan) => PLAN_TABLE[plan].entitlements[entitlement],
  );
}

/** "Max", "Max and Ultra", "Pro, Max, and Ultra". */
export function listPlans(plans: Plan[]): string {
  const names = plans.map((plan) => PLAN_TABLE[plan].name);
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

/** "1 December", for a reset date (always the first of a month, in UTC). */
export function dayAndMonth(at: Date): string {
  return `${at.getUTCDate()} ${at.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
}

/** A size in words: "10 MB", "1.5 GB". */
export function sizeInWords(bytes: number): string {
  if (bytes >= 1024 * MB)
    return `${Number((bytes / (1024 * MB)).toFixed(1))} GB`;
  return `${Number((bytes / MB).toFixed(1))} MB`;
}

/** The table as `GET /billing/limits` sends it: every plan's limits and entitlements, the hard ceiling, and the measures counted each month. */
export function limitsTable() {
  return {
    plans: PLAN_IDS.map((plan) => ({
      plan,
      name: PLAN_TABLE[plan].name,
      limits: { ...PLAN_TABLE[plan].limits },
      entitlements: { ...PLAN_TABLE[plan].entitlements },
    })),
    hard_limits: { ...HARD_LIMITS },
    monthly_measures: [...MONTHLY_MEASURES],
    resets: 'monthly_utc' as const,
  };
}
