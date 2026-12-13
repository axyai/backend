import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { getS3Config } from '../common/config/storage.config';
import { siteUrls } from '../common/site';
import type { PrismaService } from '../prisma/prisma.service';
import { parseRedisUrl, pingRedis } from '../yjs/redis-pubsub';

/** ok: answered as it should. down: asked and failed. unused: this server does not use it. unset: it cannot be asked because its settings are missing. */
export type CheckState = 'ok' | 'down' | 'unused' | 'unset';

export interface ServiceCheck {
  id: 'api' | 'database' | 'redis' | 'bucket' | 'ai' | 'compiler';
  name: string;
  state: CheckState;
  /** How long the check took, in milliseconds; null when nothing was asked. */
  ms: number | null;
  /** What was asked, for the operator: an address or a description, never a secret. */
  target: string;
  /** Why it is not ok, in plain words. */
  detail: string | null;
}

const TIMEOUT_MS = 3_000;

const NETWORK: Record<string, string> = {
  ECONNREFUSED: 'Nothing is listening at that address.',
  ENOTFOUND: 'That address does not resolve.',
  EAI_AGAIN: 'That address does not resolve.',
  ETIMEDOUT: 'The connection timed out.',
  ECONNRESET: 'The connection was cut.',
};

/** A failure in plain words: a network code named, the bucket's own refusal read, and otherwise the error's message, cut short. Read by shape, because errors from fetch and the storage client do not always pass `instanceof Error`. */
export function plainFailure(error: unknown): string {
  const record = (error ?? {}) as {
    message?: unknown;
    code?: unknown;
    name?: unknown;
    cause?: { code?: unknown };
    $metadata?: { httpStatusCode?: number };
  };
  const message = typeof record.message === 'string' ? record.message : '';
  const code =
    [record.cause?.code, record.code].find(
      (value): value is string => typeof value === 'string',
    ) ??
    /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET)\b/.exec(
      message,
    )?.[1];
  if (code && NETWORK[code]) return NETWORK[code];
  const status = record.$metadata?.httpStatusCode;
  if (status === 404 || record.name === 'NotFound')
    return 'The bucket does not exist.';
  if (status === 403 || record.name === 'Forbidden')
    return 'The bucket refused these credentials.';
  return message ? message.slice(0, 200) : 'It failed.';
}

/** Runs `work` with a deadline, timing it. */
async function timed(
  work: (signal: AbortSignal) => Promise<void>,
): Promise<{ ok: boolean; ms: number; error: string | null }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  timer.unref?.();
  try {
    await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () =>
          reject(new Error(`No answer within ${TIMEOUT_MS / 1000} seconds.`)),
        ),
      ),
    ]);
    return { ok: true, ms: Date.now() - started, error: null };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: plainFailure(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** GETs `url` and requires a 2xx answer. */
async function answers(url: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`It answered ${response.status}.`);
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url;
  }
}

/** What the panel says it asked: the scheme alone, since the host and the port may be private and the address may carry a password. */
export function redisTarget(url: string): string {
  try {
    return parseRedisUrl(url).tls ? 'Redis over TLS' : 'Redis';
  } catch {
    return 'REDIS_URL (not an address)';
  }
}

/**
 * Every service the API depends on, each asked from the server with a three-second deadline and all at once, so the panel never waits on one that hangs and the browser never reaches any of them. Redis, when REDIS_URL is set (the live connection uses it to reach every copy of the API), is asked PING over its own protocol. The bucket check is a HEAD of the bucket with the server's own credentials; the AI service and the compiler are asked at their /health; the API is asked at its own /ready over HTTP, which proves the server answers as a client would see it.
 */
export async function checkServices(
  prisma: PrismaService,
  config: ConfigService,
): Promise<ServiceCheck[]> {
  const urls = siteUrls();
  const port = config.get<string>('PORT') || '2341';
  const ready = `http://127.0.0.1:${port}/ready`;
  const bucket = getS3Config(config);
  const endpoint = config.get<string>('BUCKET_ENDPOINT_URL');
  const keyId = config.get<string>('BUCKET_ACCESS_KEY_ID');
  const keySecret = config.get<string>('BUCKET_SECRET_ACCESS_KEY');
  const redisUrl = (
    config.get<string>('REDIS_URL') ?? process.env.REDIS_URL
  )?.trim();

  const [api, database, redis, storage, ai, compiler] = await Promise.all([
    timed((signal) => answers(ready, signal)),
    timed(async () => {
      await prisma.$queryRaw`SELECT 1`;
    }),
    redisUrl ? timed((signal) => pingRedis(redisUrl, signal)) : null,
    endpoint && keyId && keySecret
      ? timed(async (signal) => {
          const client = new S3Client({
            region: bucket.region,
            endpoint,
            credentials: { accessKeyId: keyId, secretAccessKey: keySecret },
            forcePathStyle: true,
          });
          try {
            await client.send(
              new HeadBucketCommand({ Bucket: bucket.bucketName }),
              { abortSignal: signal },
            );
          } finally {
            client.destroy();
          }
        })
      : null,
    timed((signal) => answers(`${urls.ai}/health`, signal)),
    timed((signal) => answers(`${urls.compiler}/health`, signal)),
  ]);

  const row = (
    id: ServiceCheck['id'],
    name: string,
    target: string,
    result: { ok: boolean; ms: number; error: string | null },
  ): ServiceCheck => ({
    id,
    name,
    target,
    state: result.ok ? 'ok' : 'down',
    ms: result.ms,
    detail: result.error,
  });

  return [
    row('api', 'API', `${hostOf(ready)} (its own /ready)`, api),
    row('database', 'Database', 'PostgreSQL, SELECT 1', database),
    redis
      ? row('redis', 'Redis', `${redisTarget(redisUrl ?? '')}, PING`, redis)
      : {
          id: 'redis',
          name: 'Redis',
          state: 'unused',
          ms: null,
          target: 'REDIS_URL is not set',
          detail:
            'Optional with one copy of the API. The live connection then reaches only the people on this copy, and rate limits and sign-in attempts are kept in its memory. Set REDIS_URL before running more than one copy.',
        },
    storage
      ? row(
          'bucket',
          'Bucket',
          `${bucket.bucketName} at ${hostOf(endpoint ?? '')}`,
          storage,
        )
      : {
          id: 'bucket',
          name: 'Bucket',
          state: 'unset',
          ms: null,
          target: bucket.bucketName,
          detail:
            'BUCKET_ENDPOINT_URL, BUCKET_ACCESS_KEY_ID, or BUCKET_SECRET_ACCESS_KEY is not set.',
        },
    row('ai', 'AI service', `${hostOf(urls.ai)}/health`, ai),
    row('compiler', 'Compiler', `${hostOf(urls.compiler)}/health`, compiler),
  ];
}
