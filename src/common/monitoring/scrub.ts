import type {
  ErrorEvent,
  Exception,
  NodeOptions,
  StackFrame,
} from '@sentry/nestjs';
import { redactSecrets } from '../../ai/ai-secrets';

/**
 * What an error report may carry when it leaves the server for Sentry, and nothing else. Axya holds people's papers, chats, and keys, so a report is built from an allowlist rather than cleaned of a denylist: the error's type and its first line (with addresses, links' query strings, quoted text, and anything shaped like a key taken out), its stack (file paths cut to the project, no source lines, no variables), the route as a pattern (`GET /chats/:id`), the environment and release, and an anonymous request id. Everything else the SDK gathers (the request, its headers, cookies, and body, the user, breadcrumbs, extra data, the machine's name) is dropped here, whatever the SDK's own options say.
 */

/** Tags a report may keep: the route pattern, the anonymous request id, the status the caller was answered with, and an error's own code (a Prisma or network code, never a value). */
export const KEPT_TAGS = ['route', 'request_id', 'status', 'error_code'];

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const URL_TAIL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'`<>]+)[?#][^\s"'`<>]*/gi;
const QUOTED = /(["'`“‘])([^"'`”’\n]{24,})(["'`”’])/g;
/** A span as the SDK hands it to `beforeSendSpan`. */
type StreamedSpanJSON = Parameters<
  NonNullable<NodeOptions['beforeSendSpan']>
>[0];

const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/** One line of an error's text, safe to send: its first non-empty line (a database error goes on to print the query's arguments), with addresses, query strings, long quoted text (often what someone wrote), and anything shaped like a key or token taken out, cut to 300 characters. */
export function scrubText(text: unknown): string {
  if (typeof text !== 'string') return '';
  const line =
    text
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? '';
  const cleaned = redactSecrets(
    line
      .replace(JWT, '[token]')
      .replace(URL_TAIL, '$1')
      .replace(EMAIL, '[email]')
      .replace(QUOTED, '$1[text]$3'),
  );
  return cleaned.slice(0, 300);
}

/** A path or route with its query string gone and every segment that names one thing (a uuid, a number, a long token) replaced by `:id`, so the same route always reads the same. */
export function routePattern(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const [method, ...rest] = text.trim().split(/\s+/);
  const hasMethod = /^[A-Z]{3,7}$/.test(method) && rest.length > 0;
  const path = (hasMethod ? rest.join(' ') : text.trim()).split(/[?#]/)[0];
  const pattern = path
    .split('/')
    .map((segment) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        segment,
      ) ||
      /^\d+$/.test(segment) ||
      (/^[\w-]{20,}$/.test(segment) && /\d/.test(segment)) ||
      segment.includes('@')
        ? ':id'
        : segment,
    )
    .join('/');
  return `${hasMethod ? `${method} ` : ''}${pattern}`.slice(0, 200);
}

/** A file in a stack, named from the project or the package it is in, so no machine's own folders (a home directory, a container's layout) are sent. */
export function framePath(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path) return undefined;
  const clean = path.split(/[?#]/)[0];
  for (const marker of ['node_modules/', '/src/', '/dist/', '/app/', '/_next/'])
    if (clean.includes(marker)) {
      const at = clean.lastIndexOf(marker);
      return (
        marker.startsWith('/') ? clean.slice(at + 1) : clean.slice(at)
      ).slice(0, 300);
    }
  // A URL keeps its host and path; anything else keeps only its file name.
  if (/^[a-z]+:\/\//i.test(clean)) return clean.slice(0, 300);
  return clean.split(/[\\/]/).pop()?.slice(0, 300);
}

function scrubFrame(frame: StackFrame): StackFrame {
  return {
    filename: framePath(frame.filename),
    module: typeof frame.module === 'string' ? frame.module : undefined,
    function:
      typeof frame.function === 'string'
        ? frame.function.slice(0, 200)
        : undefined,
    lineno: frame.lineno,
    colno: frame.colno,
    in_app: frame.in_app,
  };
}

function scrubException(value: Exception): Exception {
  return {
    type: typeof value.type === 'string' ? value.type.slice(0, 100) : 'Error',
    value: scrubText(value.value),
    mechanism: value.mechanism
      ? {
          type: value.mechanism.type,
          handled: value.mechanism.handled,
          ...(value.mechanism.exception_id !== undefined
            ? { exception_id: value.mechanism.exception_id }
            : {}),
          ...(value.mechanism.parent_id !== undefined
            ? { parent_id: value.mechanism.parent_id }
            : {}),
          ...(value.mechanism.source !== undefined
            ? { source: value.mechanism.source }
            : {}),
        }
      : undefined,
    stacktrace: value.stacktrace?.frames
      ? { frames: value.stacktrace.frames.slice(-60).map(scrubFrame) }
      : undefined,
  };
}

/** The tags kept, each a short plain value. */
function keptTags(
  tags: ErrorEvent['tags'],
  route: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of KEPT_TAGS) {
    const value = tags?.[name];
    if (value === undefined || value === null) continue;
    out[name] = String(value).slice(0, 120);
  }
  if (out.route) out.route = routePattern(out.route) ?? out.route;
  else if (route) out.route = route;
  return out;
}

/**
 * The report as it is sent: built anew from the allowlist above, so a field the SDK adds in a later version is not sent until it is added here. `route` is the route pattern when the caller knows it better than the event does (the browser's own page).
 */
export function scrubEvent<T extends ErrorEvent>(
  event: T,
  route?: string,
): T | null {
  const transaction = routePattern(event.transaction);
  const trace = event.contexts?.trace;
  const runtime = event.contexts?.runtime;
  const kept: ErrorEvent = {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    level: event.level,
    platform: event.platform,
    environment: event.environment,
    release: event.release,
    dist: event.dist,
    sdk: event.sdk
      ? { name: event.sdk.name, version: event.sdk.version }
      : undefined,
    transaction: transaction ?? routePattern(route),
    fingerprint: event.fingerprint,
    message: event.message ? scrubText(event.message) : undefined,
    exception: event.exception?.values
      ? { values: event.exception.values.map(scrubException) }
      : undefined,
    tags: keptTags(event.tags, routePattern(route) ?? transaction),
    contexts: {
      ...(runtime
        ? { runtime: { name: runtime.name, version: runtime.version } }
        : {}),
      ...(trace?.trace_id
        ? { trace: { trace_id: trace.trace_id, span_id: trace.span_id } }
        : {}),
    },
    debug_meta: event.debug_meta,
  };
  for (const key of Object.keys(kept) as (keyof ErrorEvent)[])
    if (kept[key] === undefined) delete kept[key];
  return kept as T;
}

/** Span attributes that say what kind of work it was and how it ended, never what it carried or who asked. */
const KEPT_SPAN_ATTRIBUTE =
  /^(sentry\.(op|origin|source|sample_rate|environment|release|segment\.name|segment\.id|sdk\.name|sdk\.version|status\.message)|http\.(request\.method|response\.status_code|route|method|status_code)|db\.(system(\.name)?|operation(\.name)?)|otel\.kind|rpc\.(system|method|service)|messaging\.system)$/;

/** A span, when tracing is on (SENTRY_TRACES_SAMPLE_RATE above 0), with its name as a pattern and only the attributes above: never a URL, a query, a statement, a header, or an address. */
export function scrubSpan(span: StreamedSpanJSON): StreamedSpanJSON {
  const attributes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(span.attributes ?? {}))
    if (KEPT_SPAN_ATTRIBUTE.test(key))
      attributes[key] =
        key === 'http.route' ? (routePattern(value) ?? value) : value;
  return {
    ...span,
    name: routePattern(span.name) ?? 'span',
    attributes,
    links: undefined,
  };
}
