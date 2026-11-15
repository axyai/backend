import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';

/** Who did something: the signed-in person, kept by id and by address so the row still reads after the account is gone. */
export interface AuditActor {
  id: string;
  email: string;
}

/** What an action was done to: a kind (`user`, `session`, `platform_setting`, `mail`, `admin`) and its id, with a label a person can read. */
export interface AuditTarget {
  type: string;
  id?: string | null;
  label?: string | null;
}

/** done: it happened. refused: the server said no (a rule, a validation, a missing confirmation). failed: it was allowed and broke. */
export type AuditOutcome = 'done' | 'refused' | 'failed';

export interface AuditEvent {
  actor: AuditActor | null;
  action: string;
  target: AuditTarget;
  /** The state before the change, as plain values. Run through `redact` before it is stored. */
  before?: unknown;
  /** The state after the change. */
  after?: unknown;
  /** Anything else worth keeping (a count, a reason), also redacted. */
  details?: Record<string, unknown>;
  outcome?: AuditOutcome;
  /** Why it was refused or failed, in the server's own words. */
  reason?: string;
  risk?: 'low' | 'medium' | 'high';
  /** The request, for the address and the browser. */
  req?: Pick<Request, 'ip' | 'headers'> | null;
}

/** Field names whose values are never stored, at any depth: secrets, tokens, keys, codes, and anything that opens an account. */
const SECRET_NAME =
  /(secret|token(_?hash)?$|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|sealed|otp|backup[_-]?codes?$|authorization|cookie|signature|credential|^code$|^key$)/i;

/** Values that look like a credential whatever their field is called: a JWT, a provider or Stripe key, a bearer header. */
const SECRET_VALUE = [
  /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/,
  /^(sk|pk|rk)[-_](live|test|proj|ant|or)[-_]?[\w-]{8,}$/i,
  /^sk-[\w-]{16,}$/,
  /^whsec_[\w]{8,}$/,
  /^Bearer\s+\S+$/i,
  /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/,
];

export const REDACTED = '[redacted]';

/** A copy of `value` with every secret replaced by "[redacted]": by field name at any depth, and by shape for strings that look like a credential. Dates become ISO strings, so the row is plain JSON. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 8) return REDACTED;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const text = value.trim();
    return SECRET_VALUE.some((pattern) => pattern.test(text))
      ? REDACTED
      : value.slice(0, 2000);
  }
  if (typeof value === 'bigint') return Number(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.slice(0, 200).map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_NAME.test(key) ? REDACTED : redact(inner, depth + 1);
  }
  return out;
}

/** The client's address as the server sees it (Express's `req.ip`, which honours the trusted proxy hops set in main.ts). */
function addressOf(req: AuditEvent['req']): string | null {
  return req?.ip || null;
}

function agentOf(req: AuditEvent['req']): string | null {
  const agent = req?.headers?.['user-agent'];
  return typeof agent === 'string' ? agent.slice(0, 255) : null;
}

/**
 * Writes the audit log (the `audit_logs` table). One row per thing an operator did or tried: who (the actor's id in `user_id`, their address in the metadata), what (`action`), on what (`resource` and `resource_id`), when (`timestamp`), from where (`ip_address`, `user_agent`), how it ended (`status`: done, refused, or failed), and the state before and after, with every secret removed by `redact`. A failed write is logged and swallowed: the log must never break the action it records.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** The row as it will be stored, without writing it. Exposed so tests can check what is kept. */
  static rowFor(event: AuditEvent) {
    const metadata = redact({
      actor_email: event.actor?.email ?? null,
      target_label: event.target.label ?? null,
      before: event.before ?? null,
      after: event.after ?? null,
      details: event.details ?? null,
      reason: event.reason ?? null,
    }) as Record<string, unknown>;
    return {
      user_id: event.actor?.id ?? null,
      action: event.action.slice(0, 100),
      resource: event.target.type.slice(0, 60),
      resource_id: event.target.id
        ? String(event.target.id).slice(0, 120)
        : null,
      ip_address: addressOf(event.req),
      user_agent: agentOf(event.req),
      metadata: metadata as object,
      status: event.outcome ?? 'done',
      risk_level: event.risk ?? 'low',
    };
  }

  async record(event: AuditEvent): Promise<void> {
    try {
      await this.prisma.auditLog.create({ data: AuditService.rowFor(event) });
    } catch (error) {
      this.logger.error(
        `Could not write the audit log for ${event.action}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }
}
