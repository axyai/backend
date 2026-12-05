/**
 * The rules that decide where a notification goes and when its mail is due, as pure functions of the person's settings and the clock: which channels a category uses, whether a moment is inside the quiet window in the person's time zone, and when a row's mail goes out (at once after a short grace, at the next hour, or the next morning at eight, and never inside quiet hours). Security notices skip all of it.
 */
import {
  CHANNELS,
  DEFAULT_CHANNELS,
  LOCKED,
  isCategory,
  isDigest,
  type Category,
  type ChannelSet,
  type Digest,
} from './notification-kinds';

/** A row's mail waits this long, so a row read in the app meanwhile is not mailed and a burst of messages becomes one mail. */
export const EMAIL_GRACE_MS = 2 * 60_000;
/** A grouped row that was already mailed is mailed again no sooner than this after, so a busy chat sends at most one mail an hour. */
export const EMAIL_REPEAT_MS = 60 * 60_000;
/** The hour of the person's day the daily digest goes out. */
export const DAILY_HOUR = 8;

export interface StoredSetting {
  channels?: unknown;
  digest?: string | null;
  quiet_start?: number | null;
  quiet_end?: number | null;
  time_zone?: string | null;
}

export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const zoneOf = (setting: StoredSetting | null | undefined): string =>
  validTimeZone(setting?.time_zone) ? setting.time_zone : 'UTC';

export const digestOf = (setting: StoredSetting | null | undefined): Digest =>
  isDigest(setting?.digest) ? setting.digest : 'hourly';

/** The channels a category uses for this person: the defaults, changed by what they set. Security is always everywhere. `emailAllowed` false (the older account-wide switch) turns mail off for everything but security. */
export function channelsFor(
  setting: StoredSetting | null | undefined,
  category: Category,
  emailAllowed = true,
): ChannelSet {
  const base = { ...DEFAULT_CHANNELS[category] };
  if (LOCKED.has(category)) return { in_app: true, email: true, push: true };
  const stored =
    setting?.channels && typeof setting.channels === 'object'
      ? (setting.channels as Record<string, unknown>)[category]
      : undefined;
  if (stored && typeof stored === 'object')
    for (const channel of CHANNELS) {
      const value = (stored as Record<string, unknown>)[channel];
      if (typeof value === 'boolean') base[channel] = value;
    }
  if (!emailAllowed) base.email = false;
  return base;
}

/** Merges a change into the stored overrides, keeping only booleans for known categories and channels, and never for security. Throws a sentence for anything else. */
export function mergeChannels(
  stored: unknown,
  change: unknown,
): Record<string, Partial<ChannelSet>> {
  const out: Record<string, Partial<ChannelSet>> = {};
  if (stored && typeof stored === 'object')
    for (const [category, value] of Object.entries(stored)) {
      if (!isCategory(category) || LOCKED.has(category)) continue;
      if (!value || typeof value !== 'object') continue;
      const kept: Partial<ChannelSet> = {};
      for (const channel of CHANNELS) {
        const flag = (value as Record<string, unknown>)[channel];
        if (typeof flag === 'boolean') kept[channel] = flag;
      }
      out[category] = kept;
    }
  if (!change || typeof change !== 'object' || Array.isArray(change))
    throw new Error('channels must be an object of categories.');
  for (const [category, value] of Object.entries(change)) {
    if (!isCategory(category))
      throw new Error(`There is no notification category named ${category}.`);
    if (LOCKED.has(category))
      throw new Error('Security notices cannot be turned off.');
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`${category} must name channels.`);
    const next: Partial<ChannelSet> = { ...(out[category] ?? {}) };
    for (const [channel, flag] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (!(CHANNELS as readonly string[]).includes(channel))
        throw new Error(`There is no channel named ${channel}.`);
      if (typeof flag !== 'boolean')
        throw new Error(`${category}.${channel} must be true or false.`);
      next[channel as keyof ChannelSet] = flag;
    }
    out[category] = next;
  }
  return out;
}

/** The wall clock in a zone: its date parts and minutes after midnight. */
export function localParts(at: Date, zone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const hour = get('hour') % 24;
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    minutes: hour * 60 + get('minute'),
  };
}

/** The moment a wall-clock time in a zone happens (the first one, when a clock change repeats it; the next one, when it skips it). */
export function zonedTime(
  year: number,
  month: number,
  day: number,
  minutes: number,
  zone: string,
): Date {
  const wanted = Date.UTC(year, month - 1, day, 0, minutes);
  let guess = wanted;
  for (let i = 0; i < 3; i += 1) {
    const seen = localParts(new Date(guess), zone);
    const shown = Date.UTC(
      seen.year,
      seen.month - 1,
      seen.day,
      0,
      seen.minutes,
    );
    const diff = wanted - shown;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

const hasQuiet = (setting: StoredSetting | null | undefined) =>
  Number.isInteger(setting?.quiet_start) &&
  Number.isInteger(setting?.quiet_end) &&
  setting!.quiet_start !== setting!.quiet_end;

/** Whether `at` falls inside the person's quiet window (which may cross midnight: 22:00 to 07:00). */
export function inQuiet(
  setting: StoredSetting | null | undefined,
  at: Date,
): boolean {
  if (!hasQuiet(setting)) return false;
  const start = setting!.quiet_start!;
  const end = setting!.quiet_end!;
  const now = localParts(at, zoneOf(setting)).minutes;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** When the quiet window that contains `at` ends; `at` itself when it is not quiet. */
export function quietEnds(
  setting: StoredSetting | null | undefined,
  at: Date,
): Date {
  if (!inQuiet(setting, at)) return at;
  const zone = zoneOf(setting);
  const local = localParts(at, zone);
  const end = setting!.quiet_end!;
  const today = zonedTime(local.year, local.month, local.day, end, zone);
  if (today.getTime() > at.getTime()) return today;
  const tomorrow = new Date(
    Date.UTC(local.year, local.month - 1, local.day + 1),
  );
  return zonedTime(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    end,
    zone,
  );
}

/** When a row raised at `now` should be mailed: security at once; otherwise after the grace, at the next hour, or the next morning, as the person chose, and moved past quiet hours. */
export function emailDueAt(
  setting: StoredSetting | null | undefined,
  category: Category,
  now: Date,
): Date {
  if (LOCKED.has(category)) return now;
  const digest = digestOf(setting);
  let due: Date;
  if (digest === 'now') due = new Date(now.getTime() + EMAIL_GRACE_MS);
  else if (digest === 'hourly') {
    due = new Date(now.getTime());
    due.setUTCMinutes(0, 0, 0);
    due = new Date(due.getTime() + 60 * 60_000);
  } else {
    const zone = zoneOf(setting);
    const local = localParts(now, zone);
    due = zonedTime(local.year, local.month, local.day, DAILY_HOUR * 60, zone);
    if (due.getTime() <= now.getTime()) {
      const next = new Date(
        Date.UTC(local.year, local.month - 1, local.day + 1),
      );
      due = zonedTime(
        next.getUTCFullYear(),
        next.getUTCMonth() + 1,
        next.getUTCDate(),
        DAILY_HOUR * 60,
        zone,
      );
    }
  }
  return quietEnds(setting, due);
}
