import {
  fetchPublicHttps,
  PublicFetchError,
} from '../../common/access/public-https-fetch';

export type SourceErrorKind =
  'timeout' | 'rate_limited' | 'failed' | 'not_found';

/** Why one index gave nothing. The kind decides the sentence the page shows; the detail is for the server's own log and never holds the search text. */
export class SourceError extends Error {
  constructor(
    readonly kind: SourceErrorKind,
    detail: string,
    readonly status?: number,
  ) {
    super(detail);
    this.name = 'SourceError';
  }
}

export interface FetchedText {
  status: number;
  body: string;
}

/** One GET to an index. Replaced in tests, so no test reaches the network. */
export type SourceFetcher = (
  url: string,
  options: { timeoutMs: number; headers: Record<string, string> },
) => Promise<FetchedText>;

/** Index answers are small; a larger one is refused rather than held in memory. */
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;

/** The default fetcher: the guarded public fetch (https only, public addresses only, a deadline, a size cap), with its refusals turned into SourceError kinds. */
export const publicSourceFetcher: SourceFetcher = async (url, options) => {
  try {
    const response = await fetchPublicHttps(url, {
      maxBytes: MAX_ANSWER_BYTES,
      timeoutMs: options.timeoutMs,
      maxRedirects: 2,
      headers: options.headers,
    });
    return { status: 200, body: response.buffer.toString('utf8') };
  } catch (error) {
    throw toSourceError(error);
  }
};

export function toSourceError(error: unknown): SourceError {
  if (error instanceof SourceError) return error;
  if (error instanceof PublicFetchError) {
    if (error.status === 429)
      return new SourceError('rate_limited', error.message, 429);
    if (error.status === 404)
      return new SourceError('not_found', error.message, 404);
    if (/too long/i.test(error.message))
      return new SourceError('timeout', error.message);
    return new SourceError('failed', error.message, error.status);
  }
  return new SourceError(
    'failed',
    error instanceof Error ? error.message : 'unknown error',
  );
}

export function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SourceError('failed', 'The answer was not JSON.');
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Keeps one index within its published limits: at most `concurrency` requests open at once and at least `minIntervalMs` between starts. A request that could not start before its deadline is given up as rate limited instead of queueing past the search's timeout. After the index answers 429, `coolDown` makes every request skip it for a while, so a limit is respected rather than hammered.
 */
export class SourceLimiter {
  private active = 0;
  private nextStart = 0;
  private coolUntil = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    readonly minIntervalMs: number,
    readonly concurrency: number,
  ) {}

  coolDown(ms: number) {
    this.coolUntil = Math.max(this.coolUntil, Date.now() + ms);
  }

  get coolingDown() {
    return Date.now() < this.coolUntil;
  }

  async run<T>(task: () => Promise<T>, deadline: number): Promise<T> {
    if (this.coolingDown) {
      throw new SourceError('rate_limited', 'Cooling down after a 429.');
    }
    await this.acquire(deadline);
    try {
      const now = Date.now();
      const wait = Math.max(0, this.nextStart - now);
      if (now + wait >= deadline) {
        throw new SourceError('rate_limited', 'No turn before the deadline.');
      }
      this.nextStart = now + wait + this.minIntervalMs;
      if (wait > 0) await sleep(wait);
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(deadline: number): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        clearTimeout(timer);
        this.active += 1;
        resolve();
      };
      const timer = setTimeout(
        () => {
          const index = this.waiting.indexOf(grant);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(
            new SourceError('rate_limited', 'No turn before the deadline.'),
          );
        },
        Math.max(0, deadline - Date.now()),
      );
      this.waiting.push(grant);
    });
  }

  private release() {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }
}
