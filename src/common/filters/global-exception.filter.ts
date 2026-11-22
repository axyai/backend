import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { reportError } from '../monitoring/error-reporting';

const GENERIC_500 = 'Something went wrong on our side. Try again in a moment.';

const GENERIC: Record<number, string> = {
  502: 'A service Axya depends on did not answer properly. Try again in a moment.',
  503: 'This part of Axya is temporarily unavailable. Try again in a moment.',
  504: 'This took too long and was stopped. Try again in a moment.',
};

/** Text that came from the runtime or the network rather than from us: socket errors, internal addresses, stack frames, file paths. */
const INTERNAL_DETAIL =
  /E(CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|AI_AGAIN|PIPE|HOSTUNREACH)\b|getaddrinfo|socket hang up|\.internal\b|\blocalhost\b|\b\d{1,3}(\.\d{1,3}){3}\b|\n\s+at |node_modules|\/(app|usr|home|var)\/|status code \d{3}|axios|fetch failed/i;

/** Text that came from the database layer: it names tables, columns, and source files. */
const DATABASE_DETAIL =
  /prisma|Invalid `this\.|does not exist in the current database/i;

/** An error express's body parser raised (a body over the route's limit, or one that is not JSON): it names its kind in `type` and carries a 4xx status. */
function isBodyError(
  exception: unknown,
): exception is Error & { status: number; type: string } {
  const error = exception as { status?: unknown; type?: unknown } | null;
  return (
    exception instanceof Error &&
    typeof error?.type === 'string' &&
    /^(entity|request|encoding|charset|parameters)\./.test(error.type) &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500
  );
}

/** The route the request matched, as a pattern with its method (`GET /chats/:id`), or the method alone when nothing matched; never the path as asked, which carries ids and a query string. */
export function routeOf(request: Request): string {
  const { route } = request as unknown as { route?: { path?: unknown } };
  const path =
    typeof route?.path === 'string'
      ? `${request.baseUrl ?? ''}${route.path}`
      : '(no route)';
  return `${request.method} ${path}`;
}

/**
 * Decides what an error looks like to the person who caused it. A 4xx keeps its message, because it is a sentence written for them. A 5xx nobody wrote a message for (a bug, a thrown Error) never shows its text in production. A 502, 503, or 504 raised on purpose is our own sentence about something we depend on, so it passes, unless it carries the fingerprints of a raw network or runtime error. Database text never leaves the server in any environment. The full error is always logged, with the path and the status and never the request body.
 *
 * It also decides what is reported to Sentry (when SENTRY_DSN is set): every answer of 500 or above, and an error that carried database text (answered as a 500 whatever its status), each under an anonymous request id that the log line and the answer carry too. A 4xx is a refusal written for the caller and is never reported, nor is a body the parser would not read.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');
  /** Where a reported error goes; a test puts a stand-in here. */
  report = reportError;

  catch(exception: unknown, host: ArgumentsHost) {
    // WebSocket gateways handle their own errors; this filter only shapes HTTP answers.
    if (host.getType() !== 'http') return;

    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();
    const production = process.env.NODE_ENV === 'production';

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: unknown = 'Unknown error';
    let name = 'UnknownError';
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message =
        typeof body === 'string'
          ? body
          : ((body as { message?: unknown }).message ?? body);
      name = exception.name;
    } else if (isBodyError(exception)) {
      // The body parser's refusal, raised before any route ran: the caller's mistake, answered in our words (its own text can quote the body).
      status = exception.status;
      message =
        status === 413
          ? 'That request is too large.'
          : 'The request body could not be read. Send valid JSON.';
      name = exception.type;
    } else if (exception instanceof Error) {
      message = exception.message;
      name = exception.name;
    }
    const text =
      typeof message === 'string' ? message : JSON.stringify(message);
    const databaseText = DATABASE_DETAIL.test(text);

    // Ours to fix: anything answered with 500 or above, and database text whatever status it came with (it is answered as a 500 below).
    let requestId: string | null = null;
    if (status >= 500 || databaseText) {
      requestId = this.report(exception, {
        route: routeOf(request),
        status: databaseText ? HttpStatus.INTERNAL_SERVER_ERROR : status,
        deliberate:
          exception instanceof HttpException && status >= 500 && !databaseText,
      });
      this.logger.error(
        JSON.stringify({
          status,
          method: request.method,
          path: request.path,
          error: name,
          message: text,
          request_id: requestId,
          ...(exception instanceof Error && !production
            ? { stack: exception.stack }
            : {}),
        }),
      );
    }

    // A streamed answer has already sent its headers; the stream's own code ends it, and writing a JSON body here would throw.
    if (response.headersSent) return;

    if (databaseText) {
      response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: GENERIC_500,
        timestamp: new Date().toISOString(),
        request_id: requestId,
      });
      return;
    }

    if (production && status >= 500) {
      const deliberate =
        exception instanceof HttpException && status in GENERIC;
      if (
        !deliberate ||
        typeof message !== 'string' ||
        INTERNAL_DETAIL.test(message)
      ) {
        response.status(status).json({
          statusCode: status,
          message: GENERIC[status] ?? GENERIC_500,
          // The time and the request id let support find the log entry.
          timestamp: new Date().toISOString(),
          request_id: requestId,
        });
        return;
      }
    }

    // Everything else keeps its own shape: Nest's body for an HttpException (so fields such as secondsRemaining survive), or the message for a plain error outside production.
    const body =
      exception instanceof HttpException &&
      typeof exception.getResponse() === 'object'
        ? (exception.getResponse() as Record<string, unknown>)
        : { statusCode: status, message };
    response.status(status).json({
      ...body,
      statusCode: status,
      ...(status >= 500
        ? { timestamp: new Date().toISOString(), request_id: requestId }
        : {}),
    });
  }
}
