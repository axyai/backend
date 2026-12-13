import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import {
  ENTITLEMENTS,
  PLAN_TABLE,
  type LimitName,
} from '../common/plan-limits';
import { NotificationStream } from '../notifications/notification-stream.service';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import { ROOT_ONLY_IN_PANEL } from './admin.guard';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../common/email/email.service';
import { wrapEmailTemplate } from '../common/email/email-template';
import { isRootAdmin } from '../common/root-admin.guard';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import type { AdminActor } from './admin.guard';

const LIMIT_NAMES = Object.keys(PLAN_TABLE.free.limits) as LimitName[];

/** Checks a plan override from the panel against the names in common/plan-limits.ts: each limit a whole number of at least 0 (or null for unlimited), each entitlement true or false, a note of at most 500 characters, and an end in the future. Throws a sentence naming what is wrong. */
export function validOverride(
  input: {
    limits?: unknown;
    entitlements?: unknown;
    note?: unknown;
    expires_at?: unknown;
  },
  now = new Date(),
): {
  limits: Record<string, number | null>;
  entitlements: Record<string, boolean>;
  note: string | null;
  expires_at: Date | null;
} {
  const limits: Record<string, number | null> = {};
  const entitlements: Record<string, boolean> = {};
  const object = (value: unknown, name: string) => {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value))
      throw new BadRequestException(
        `${name} must name each one with its value.`,
      );
    return value as Record<string, unknown>;
  };
  for (const [name, value] of Object.entries(object(input.limits, 'limits'))) {
    if (!(LIMIT_NAMES as string[]).includes(name))
      throw new BadRequestException(
        `There is no limit named ${name}. Limits are ${LIMIT_NAMES.join(', ')}.`,
      );
    if (
      value !== null &&
      !(
        Number.isInteger(value) &&
        (value as number) >= 0 &&
        (value as number) <= 1e12
      )
    )
      throw new BadRequestException(
        `The limit ${name} must be a whole number of 0 or more, or empty for unlimited.`,
      );
    limits[name] = value as number | null;
  }
  for (const [name, value] of Object.entries(
    object(input.entitlements, 'entitlements'),
  )) {
    if (!(ENTITLEMENTS as readonly string[]).includes(name))
      throw new BadRequestException(
        `There is no entitlement named ${name}. Entitlements are ${ENTITLEMENTS.join(', ')}.`,
      );
    if (typeof value !== 'boolean')
      throw new BadRequestException(
        `The entitlement ${name} must be on or off.`,
      );
    entitlements[name] = value;
  }
  if (!Object.keys(limits).length && !Object.keys(entitlements).length)
    throw new BadRequestException(
      'An override must change at least one limit or entitlement. To remove it, clear it.',
    );
  const note =
    typeof input.note === 'string'
      ? input.note.trim().slice(0, 500) || null
      : null;
  let expires: Date | null = null;
  if (
    input.expires_at !== undefined &&
    input.expires_at !== null &&
    input.expires_at !== ''
  ) {
    const raw = input.expires_at;
    expires = new Date(
      typeof raw === 'string' || typeof raw === 'number' || raw instanceof Date
        ? raw
        : Number.NaN,
    );
    if (Number.isNaN(expires.getTime()))
      throw new BadRequestException('The end must be a date.');
    if (expires.getTime() <= now.getTime())
      throw new BadRequestException('The end must be in the future.');
  }
  return { limits, entitlements, note, expires_at: expires };
}

/** A change as the controller writes it to the audit log: what it was done to, the state before and after, and anything else worth keeping. */
export interface ActionResult<T> {
  result: T;
  target: { type: string; id: string; label: string };
  before?: unknown;
  after?: unknown;
  details?: Record<string, unknown>;
}

/**
 * What the root administrator can change from the panel, and the rules around each:
 * - End one session, or every session, of a person: their tokens for that session stop working at once (the same calls as the person's own Settings).
 * - Reset two-factor sign-in for a person locked out of their authenticator: the secret and backup codes are removed, and the next sign-in asks only for the emailed code.
 * - Delete an account forever, through the same call as the person's own Delete account, once the typed confirmation matches their address. Refused while they own projects (deleting them would take other members' work, and the database refuses it) or hold a Stripe subscription (it would keep charging).
 * - Never any of these on the administrator's own account: the panel cannot lock its operator out.
 * The controller checks the fresh confirmation the sensitive ones need and writes every attempt to the audit log.
 */
@Injectable()
export class AdminActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    /** Closes a suspended person's notification streams at once. */
    @Optional() private readonly stream?: NotificationStream,
    /** Tells a person about security changes made from the panel (always on). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  /** The person an action is for, after the rules about who may be acted on. */
  private async target(actor: AdminActor, id: string) {
    const person = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        suspended_at: true,
        admin_granted_at: true,
      },
    });
    if (!person) throw new NotFoundException('There is no such person.');
    if (
      person.id === actor.id ||
      isRootAdmin(person.email, this.config.get<string>('ADMIN_EMAIL'))
    )
      throw new ForbiddenException(
        'The administrator account cannot be changed from the panel. Use Settings for your own account.',
      );
    if (person.admin_granted_at && actor.role !== 'root')
      throw new ForbiddenException(
        "Only the root administrator can change another administrator's account.",
      );
    return person;
  }

  private label(person: { full_name: string; email: string }) {
    return `${person.full_name} <${person.email}>`;
  }

  async endSession(
    actor: AdminActor,
    personId: string,
    sessionId: string,
  ): Promise<ActionResult<{ ended: number }>> {
    const person = await this.target(actor, personId);
    const session = await this.prisma.userSession.findFirst({
      where: { id: sessionId, user_id: personId },
      select: {
        id: true,
        device_name: true,
        browser: true,
        os: true,
        ip_address: true,
        last_active: true,
        created_at: true,
      },
    });
    if (!session)
      throw new NotFoundException('That session has already ended.');
    await this.users.deleteUserSession(personId, sessionId);
    return {
      result: { ended: 1 },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: { session },
      after: { session: null },
    };
  }

  async endAllSessions(
    actor: AdminActor,
    personId: string,
  ): Promise<ActionResult<{ ended: number }>> {
    const person = await this.target(actor, personId);
    const count = await this.prisma.userSession.count({
      where: { user_id: personId },
    });
    await this.users.deleteAllUserSessions(personId);
    return {
      result: { ended: count },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: { sessions: count },
      after: { sessions: 0 },
    };
  }

  async resetTwoFactor(
    actor: AdminActor,
    personId: string,
  ): Promise<ActionResult<{ two_factor_enabled: false }>> {
    const person = await this.target(actor, personId);
    const security = await this.prisma.userSecurity.findUnique({
      where: { user_id: personId },
      select: {
        two_factor_enabled: true,
        two_factor_secret: true,
        backup_codes: true,
      },
    });
    if (!security?.two_factor_enabled && !security?.two_factor_secret)
      throw new ConflictException(
        'Two-factor sign-in is already off for this person.',
      );
    await this.prisma.userSecurity.update({
      where: { user_id: personId },
      data: {
        two_factor_enabled: false,
        two_factor_secret: null,
        backup_codes: [],
      },
    });
    void this.notify?.twoFactorChanged({
      userId: personId,
      on: false,
      byAdmin: true,
    });
    return {
      result: { two_factor_enabled: false },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: {
        two_factor_enabled: !!security.two_factor_enabled,
        backup_codes_remaining: security.backup_codes.length,
      },
      after: { two_factor_enabled: false, backup_codes_remaining: 0 },
    };
  }

  async deleteAccount(
    actor: AdminActor,
    personId: string,
    confirmation: string,
  ): Promise<ActionResult<{ deleted: true }>> {
    const person = await this.target(actor, personId);
    if (confirmation.trim().toLowerCase() !== person.email.toLowerCase())
      throw new BadRequestException(
        "Type the person's email address exactly to confirm.",
      );
    // trash: every project and chat the person owns, trashed ones too, since deleting the account takes them all.
    const [projects, billing, chats, sessions] = await Promise.all([
      this.prisma.project.count({ where: { created_by: personId } }),
      this.prisma.userBilling.findUnique({
        where: { user_id: personId },
        select: { stripe_subscription_id: true },
      }),
      this.prisma.chat.count({ where: { created_by: personId } }),
      this.prisma.userSession.count({ where: { user_id: personId } }),
    ]);
    if (projects > 0)
      throw new ConflictException(
        `This person owns ${projects === 1 ? 'a project' : `${projects} projects`}. Projects can hold other members' chats and papers, so the account cannot be deleted while it owns any.`,
      );
    if (
      billing?.stripe_subscription_id &&
      person.subscription_status !== 'cancelled'
    )
      throw new ConflictException(
        'This person has a Stripe subscription. Cancel it in Stripe first, so it stops charging, then delete the account.',
      );
    // The same call as the person's own Delete account (DELETE /users/me): the row goes, and the database removes what hangs from it.
    await this.users.deleteUser(personId);
    return {
      result: { deleted: true },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: {
        email: person.email,
        username: person.username,
        full_name: person.full_name,
        plan: person.subscription_tier,
        created_at: person.created_at,
        chats,
        sessions,
      },
      after: null,
    };
  }

  /** Suspends an account: it cannot sign in, every session and live connection ends at once, and what it shared stays with the others. */
  async suspend(
    actor: AdminActor,
    personId: string,
    reason: string,
  ): Promise<ActionResult<{ suspended: true; sessions_ended: number }>> {
    const person = await this.target(actor, personId);
    if (person.suspended_at)
      throw new ConflictException('This account is already suspended.');
    const clean = reason.trim();
    await this.prisma.user.update({
      where: { id: personId },
      data: {
        suspended_at: new Date(),
        suspended_reason: clean,
        suspended_by: actor.id,
      },
    });
    const sessions = await this.prisma.userSession.count({
      where: { user_id: personId },
    });
    await this.users.deleteAllUserSessions(personId);
    this.stream?.closeFor(personId, 'account');
    void this.notify?.suspended({ userId: personId });
    return {
      result: { suspended: true, sessions_ended: sessions },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: { suspended: false, sessions },
      after: { suspended: true, reason: clean, sessions: 0 },
    };
  }

  async liftSuspension(
    actor: AdminActor,
    personId: string,
  ): Promise<ActionResult<{ suspended: false }>> {
    const person = await this.target(actor, personId);
    if (!person.suspended_at)
      throw new ConflictException('This account is not suspended.');
    const before = await this.prisma.user.findUnique({
      where: { id: personId },
      select: { suspended_at: true, suspended_reason: true },
    });
    await this.prisma.user.update({
      where: { id: personId },
      data: { suspended_at: null, suspended_reason: null, suspended_by: null },
    });
    return {
      result: { suspended: false },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: {
        suspended: true,
        since: before?.suspended_at,
        reason: before?.suspended_reason,
      },
      after: { suspended: false },
    };
  }

  /** Makes an account an administrator of the panel. The root administrator only. */
  async grantAdmin(
    actor: AdminActor,
    email: string,
  ): Promise<ActionResult<{ granted: true; id: string }>> {
    if (actor.role !== 'root') throw new ForbiddenException(ROOT_ONLY_IN_PANEL);
    const person = await this.prisma.user.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' } },
      select: {
        id: true,
        email: true,
        full_name: true,
        admin_granted_at: true,
        suspended_at: true,
      },
    });
    if (!person)
      throw new NotFoundException('There is no account with that address.');
    if (isRootAdmin(person.email, this.config.get<string>('ADMIN_EMAIL')))
      throw new ConflictException(
        'That is the root administrator, who is always an administrator.',
      );
    if (person.admin_granted_at)
      throw new ConflictException('That person is already an administrator.');
    if (person.suspended_at)
      throw new ConflictException(
        'A suspended account cannot be an administrator.',
      );
    await this.prisma.user.update({
      where: { id: person.id },
      data: { admin_granted_at: new Date(), admin_granted_by: actor.id },
    });
    return {
      result: { granted: true, id: person.id },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: { administrator: false },
      after: { administrator: true },
    };
  }

  /** Takes the panel away from a granted administrator. The root administrator only, and never from the root administrator. */
  async revokeAdmin(
    actor: AdminActor,
    personId: string,
  ): Promise<ActionResult<{ revoked: true }>> {
    if (actor.role !== 'root') throw new ForbiddenException(ROOT_ONLY_IN_PANEL);
    const person = await this.prisma.user.findUnique({
      where: { id: personId },
      select: {
        id: true,
        email: true,
        full_name: true,
        admin_granted_at: true,
      },
    });
    if (!person) throw new NotFoundException('There is no such person.');
    if (isRootAdmin(person.email, this.config.get<string>('ADMIN_EMAIL')))
      throw new ForbiddenException('The root administrator cannot be removed.');
    if (!person.admin_granted_at)
      throw new ConflictException('That person is not an administrator.');
    await this.prisma.user.update({
      where: { id: person.id },
      data: { admin_granted_at: null, admin_granted_by: null },
    });
    return {
      result: { revoked: true },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: { administrator: true, since: person.admin_granted_at },
      after: { administrator: false },
    };
  }

  /** Sets or changes a person's plan override, checked against the plan table's names. */
  async setOverride(
    actor: AdminActor,
    personId: string,
    input: {
      limits?: unknown;
      entitlements?: unknown;
      note?: unknown;
      expires_at?: unknown;
    },
  ): Promise<ActionResult<{ override: unknown }>> {
    const person = await this.target(actor, personId);
    const value = validOverride(input);
    const before = await this.prisma.planOverride.findUnique({
      where: { user_id: personId },
    });
    const data = {
      limits: value.limits as Prisma.InputJsonValue,
      entitlements: value.entitlements as Prisma.InputJsonValue,
      note: value.note,
      expires_at: value.expires_at,
      set_by: actor.id,
    };
    const after = await this.prisma.planOverride.upsert({
      where: { user_id: personId },
      create: { user_id: personId, ...data },
      update: data,
    });
    return {
      result: { override: after },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: before
        ? {
            limits: before.limits,
            entitlements: before.entitlements,
            note: before.note,
            expires_at: before.expires_at,
          }
        : null,
      after: {
        limits: after.limits,
        entitlements: after.entitlements,
        note: after.note,
        expires_at: after.expires_at,
      },
    };
  }

  async clearOverride(
    actor: AdminActor,
    personId: string,
  ): Promise<ActionResult<{ override: null }>> {
    const person = await this.target(actor, personId);
    const before = await this.prisma.planOverride.findUnique({
      where: { user_id: personId },
    });
    if (!before)
      throw new NotFoundException('This person has no plan override.');
    await this.prisma.planOverride.delete({ where: { user_id: personId } });
    return {
      result: { override: null },
      target: { type: 'user', id: person.id, label: this.label(person) },
      before: {
        limits: before.limits,
        entitlements: before.entitlements,
        note: before.note,
        expires_at: before.expires_at,
      },
      after: null,
    };
  }

  /** A short message to the administrator's own address, to see that mail leaves the server. No other recipient is possible. */
  async sendTestMail(
    actor: AdminActor,
  ): Promise<ActionResult<{ handled: boolean }>> {
    const handled = await this.email.send({
      to: actor.email,
      subject: 'Axya mail test',
      text: `This is a test message from the Axya operators' panel, sent at ${new Date().toISOString()} to the administrator's own address. Nothing needs to be done.`,
      html: wrapEmailTemplate({
        preheader: 'A test message from the operators’ panel.',
        content: `<p>This is a test message from the Axya operators’ panel, sent at ${new Date().toISOString()} to the administrator’s own address.</p><p>Nothing needs to be done.</p>`,
      }),
    });
    return {
      result: { handled },
      target: { type: 'mail', id: 'test', label: actor.email },
      details: { to: actor.email, handled },
    };
  }
}
