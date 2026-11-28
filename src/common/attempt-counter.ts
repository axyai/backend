/**
 * Counts guesses at a secret (a sign-in code, an authenticator code) so a limit on them holds however many copies of the backend run and however many requests arrive at once. With `REDIS_URL` set, the count lives in Redis and is taken in one script (read, refuse or add, and push the expiry back), so no two requests on any copies can both take the last attempt. Without it there is one copy, and the count lives in its memory, taken the same way: added before the secret is checked, never after. If Redis is set but does not answer, this copy counts on its own until it does, and says so in the log.
 *
 * Keys are hashed before they reach Redis, so an email address is never stored there.
 */
import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisCommands } from '../yjs/redis-pubsub';

export type AttemptResult =
  { ok: true; count: number } | { ok: false; retryMs: number };

/** Reads the count; at the limit it answers with the negative of the time left. Otherwise it adds one and pushes the expiry to a full window from now. */
const TAKE = `local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n >= tonumber(ARGV[1]) then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl < 1 then ttl = 1 end
  return -ttl
end
n = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return n`;

export class AttemptCounter {
  private readonly logger = new Logger(AttemptCounter.name);
  private readonly local = new Map<string, { count: number; until: number }>();
  private warned = false;
  now: () => number = () => Date.now();

  constructor(private readonly redis: RedisCommands | null) {}

  private redisKey(key: string): string {
    return `axya:attempts:${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
  }

  /** Takes one attempt under `key`, unless `max` have been taken within `windowMs` of the last one: then it refuses with the time until the count is forgotten. Each attempt taken starts the window again; a refused one does not, so someone who keeps guessing at the limit does not keep the owner locked out. */
  async take(
    key: string,
    max: number,
    windowMs: number,
  ): Promise<AttemptResult> {
    if (this.redis) {
      try {
        const reply = await this.redis.command([
          'EVAL',
          TAKE,
          '1',
          this.redisKey(key),
          String(max),
          String(windowMs),
        ]);
        if (typeof reply === 'number')
          return reply < 0
            ? { ok: false, retryMs: -reply }
            : { ok: true, count: reply };
      } catch {
        // Counted on this copy below.
      }
      if (!this.warned) {
        this.warned = true;
        this.logger.warn(
          'Redis did not answer a count of attempts; counting on this copy until it does.',
        );
      }
    }
    return this.takeHere(key, max, windowMs);
  }

  /** Forgets the count under `key` (a right answer). */
  async clear(key: string): Promise<void> {
    this.local.delete(key);
    if (this.redis)
      await this.redis
        .command(['DEL', this.redisKey(key)])
        .catch(() => undefined);
  }

  private takeHere(key: string, max: number, windowMs: number): AttemptResult {
    const now = this.now();
    const entry = this.local.get(key);
    const live = entry && entry.until > now ? entry : null;
    if (live && live.count >= max)
      return { ok: false, retryMs: Math.max(1, live.until - now) };
    const count = (live?.count ?? 0) + 1;
    this.local.set(key, { count, until: now + windowMs });
    if (this.local.size > 10_000)
      for (const [k, v] of this.local) if (v.until <= now) this.local.delete(k);
    return { ok: true, count };
  }
}

let shared: AttemptCounter | null = null;

/** This copy's counter: in Redis when `REDIS_URL` is set, in memory otherwise. */
export function sharedAttempts(): AttemptCounter {
  if (!shared) {
    const url = process.env.REDIS_URL?.trim();
    shared = new AttemptCounter(url ? new RedisCommands(url) : null);
  }
  return shared;
}
