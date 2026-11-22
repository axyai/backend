import * as Sentry from '@sentry/nestjs';
import { randomUUID } from 'crypto';
import { routePattern, scrubEvent, scrubSpan } from './scrub';

/**
 * Error reporting to Sentry, off unless SENTRY_DSN is set. What a report may carry is decided in scrub.ts; the options here make the SDK collect as little as it can in the first place (no user, cookies, headers, bodies, query strings, local variables, source lines, or breadcrumbs), so the allowlist there is the second wall, not the only one. Which errors are reported is the exception filter's decision (common/filters/global-exception.filter.ts): failures of ours, never a refusal written for the caller.
 */

/** The SDK integrations that gather what a report must not carry: the request, source lines around each frame, local variables, console output, and the installed packages. */
const DROPPED_INTEGRATIONS = new Set([
  'RequestData',
  'ContextLines',
  'LocalVariables',
  'LocalVariablesAsync',
  'Console',
  'Modules',
]);

/** SENTRY_TRACES_SAMPLE_RATE as a share between 0 and 1; anything else, or nothing, is 0 (no tracing). */
export function tracesSampleRate(value: string | undefined): number {
  const rate = Number((value ?? '').trim());
  return Number.isFinite(rate) && rate > 0 ? Math.min(rate, 1) : 0;
}

/** The options Sentry is started with, or null when it stays off: no SENTRY_DSN, or a test run. */
export function sentryOptions(
  env: NodeJS.ProcessEnv = process.env,
): Sentry.NodeOptions | null {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn || env.NODE_ENV === 'test') return null;
  const rate = tracesSampleRate(env.SENTRY_TRACES_SAMPLE_RATE);
  const commit = env.RAILWAY_GIT_COMMIT_SHA?.trim();
  return {
    dsn,
    environment: env.NODE_ENV || 'development',
    ...(commit ? { release: commit.slice(0, 12) } : {}),
    // Never the machine's own name.
    serverName: 'api',
    ...(rate > 0 ? { tracesSampleRate: rate } : {}),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    integrations: (defaults) =>
      defaults.filter(
        (integration) => !DROPPED_INTEGRATIONS.has(integration.name),
      ),
    beforeSend: (event) => scrubEvent(event),
    beforeSendSpan: scrubSpan,
  };
}

/** Starts Sentry when SENTRY_DSN is set; answers whether it did. */
export function startErrorReporting(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const options = sentryOptions(env);
  if (!options) return false;
  Sentry.init(options);
  return true;
}

/** Whether this server reports errors (the System page says so). */
export function errorReportingOn(env: NodeJS.ProcessEnv = process.env) {
  return !!env.SENTRY_DSN?.trim();
}

export interface ReportContext {
  /** The route as a pattern, with the method: `GET /chats/:id`. */
  route?: string;
  status: number;
  /** A 5xx we raised on purpose (a service we depend on is down) rather than a bug. */
  deliberate?: boolean;
}

/** A code an error carries about itself (Prisma's P2002, a socket's ECONNREFUSED), which names the kind of failure and never a value. */
function codeOf(exception: unknown): string | undefined {
  const code = (exception as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(code)
    ? code
    : undefined;
}

/** Sends one error to Sentry (a no-op while it is off) and answers the anonymous id it was filed under, which the log line and the answer's body carry too, so the three can be matched. */
export function reportError(
  exception: unknown,
  context: ReportContext,
): string {
  const requestId = randomUUID();
  if (!Sentry.isInitialized()) return requestId;
  Sentry.withScope((scope) => {
    scope.setTag('request_id', requestId);
    scope.setTag('status', String(context.status));
    const route = routePattern(context.route);
    if (route) {
      scope.setTag('route', route);
      scope.setTransactionName(route);
    }
    const code = codeOf(exception);
    if (code) scope.setTag('error_code', code);
    scope.setLevel(context.deliberate ? 'warning' : 'error');
    Sentry.captureException(
      exception instanceof Error
        ? exception
        : new Error(`Non-error thrown (${typeof exception})`),
    );
  });
  return requestId;
}
