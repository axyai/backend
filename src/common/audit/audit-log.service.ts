import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Request } from 'express';

export enum AuditAction {
  // Auth events
  LOGIN_INITIATED = 'auth.login.initiated',
  LOGIN_SUCCESS = 'auth.login.success',
  LOGIN_FAILED = 'auth.login.failed',
  REGISTRATION_INITIATED = 'auth.registration.initiated',
  REGISTRATION_SUCCESS = 'auth.registration.success',
  LOGOUT = 'auth.logout',
  TOKEN_REFRESHED = 'auth.token.refreshed',
  TOKEN_REFRESH_FAILED = 'auth.token.refresh_failed',

  // OTP events
  OTP_SENT = 'auth.otp.sent',
  OTP_VERIFIED = 'auth.otp.verified',
  OTP_FAILED = 'auth.otp.failed',
  OTP_RATE_LIMITED = 'auth.otp.rate_limited',
  OTP_BRUTE_FORCE_LOCKOUT = 'auth.otp.brute_force_lockout',

  // Session events
  SESSION_CREATED = 'session.created',
  SESSION_DELETED = 'session.deleted',
  SESSION_ALL_DELETED = 'session.all_deleted',

  // 2FA events
  TWO_FACTOR_SETUP = 'auth.2fa.setup',
  TWO_FACTOR_ENABLED = 'auth.2fa.enabled',
  TWO_FACTOR_DISABLED = 'auth.2fa.disabled',
  TWO_FACTOR_BACKUP_REGENERATED = 'auth.2fa.backup_regenerated',

  // User events
  USER_PROFILE_UPDATED = 'user.profile.updated',
  USER_SECURITY_UPDATED = 'user.security.updated',
  USER_DELETED = 'user.deleted',

  // Resource access
  CHAT_CREATED = 'chat.created',
  CHAT_DELETED = 'chat.deleted',
  PROJECT_CREATED = 'project.created',
  PROJECT_MEMBER_ADDED = 'project.member.added',
  PROJECT_MEMBER_REMOVED = 'project.member.removed',

  // Billing
  SUBSCRIPTION_CREATED = 'billing.subscription.created',
  SUBSCRIPTION_CANCELLED = 'billing.subscription.cancelled',
  PAYMENT_FAILED = 'billing.payment.failed',

  // Security
  SUSPICIOUS_ACTIVITY = 'security.suspicious_activity',
  UNAUTHORIZED_ACCESS = 'security.unauthorized_access',
}

export enum RiskLevel {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
  CRITICAL = 'critical',
}

interface AuditLogEntry {
  userId?: string;
  action: AuditAction;
  resource: string;
  resourceId?: string;
  metadata?: Record<string, any>;
  status?: 'success' | 'failure';
  riskLevel?: RiskLevel;
  req?: Request;
}

@Injectable()
export class AuditLogService {
  constructor(private prisma: PrismaService) {}

  /**
   * Log an auditable event. This is fire-and-forget — audit logging
   * should never block or fail the primary operation.
   */
  async log(entry: AuditLogEntry): Promise<void> {
    try {
      await this.prisma.$queryRawUnsafe(
        `INSERT INTO audit_logs (id, timestamp, user_id, action, resource, resource_id, ip_address, user_agent, metadata, status, risk_level)
         VALUES (gen_random_uuid(), NOW(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        entry.userId || null,
        entry.action,
        entry.resource,
        entry.resourceId || null,
        entry.req ? this.extractIp(entry.req) : null,
        entry.req?.headers?.['user-agent'] || null,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
        entry.status || 'success',
        entry.riskLevel || RiskLevel.LOW,
      );
    } catch {
      // Audit logging must never crash the application.
      // In production, this should alert to a monitoring service.
      console.error('[AUDIT] Failed to write audit log entry');
    }
  }

  /**
   * Convenience: log from an Express request context.
   */
  async logFromRequest(
    req: Request,
    action: AuditAction,
    resource: string,
    extra?: {
      resourceId?: string;
      metadata?: Record<string, any>;
      status?: 'success' | 'failure';
      riskLevel?: RiskLevel;
    },
  ): Promise<void> {
    const userId = (req as any).user?.id;
    await this.log({
      userId,
      action,
      resource,
      resourceId: extra?.resourceId,
      metadata: extra?.metadata,
      status: extra?.status,
      riskLevel: extra?.riskLevel,
      req,
    });
  }

  private extractIp(req: Request): string | null {
    return (
      req.ip ||
      req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() ||
      null
    );
  }
}
