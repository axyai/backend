import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AccessPolicyService } from '../auth/access-policy.service';
import { AuditService, type AuditTarget } from '../audit/audit.service';
import {
  AdminActionsService,
  type ActionResult,
} from './admin-actions.service';
import {
  AdminGuard,
  ROOT_ONLY_IN_PANEL,
  type AdminRequest,
} from './admin.guard';
import { AdminMailService } from './admin-mail.service';
import { AdminService, isPersonSort } from './admin.service';
import {
  AccessDto,
  ConfirmDto,
  DeleteAccountDto,
  GrantAdminDto,
  PlanOverrideDto,
  SuspendDto,
} from './dto/admin.dto';
import { StepUpService } from './step-up.service';

const int = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Number(value);
  return Number.isFinite(n) && value !== undefined && value !== ''
    ? Math.min(Math.max(Math.floor(n), min), max)
    : fallback;
};

const date = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * The operators' panel's API, for the root administrator only (AdminGuard: ADMIN_EMAIL, and from a browser only the admin host or localhost outside production). Reads return accounts, counts, sizes, and titles, never what people wrote. Every change goes through `change`, which writes it to the audit log with the operator, the target, the address it came from, and the state before and after, whether it was done, refused, or failed. The sensitive changes (deleting an account, resetting someone's two-factor, changing who may sign up) also need a fresh confirmation from the administrator's authenticator (StepUpService).
 */
@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly actions: AdminActionsService,
    private readonly audit: AuditService,
    private readonly stepUp: StepUpService,
    private readonly access: AccessPolicyService,
    private readonly mailEvents: AdminMailService,
  ) {}

  /** Runs one change and records it: done with its before and after, refused (a 4xx) with the server's sentence, or failed. */
  private async change<T>(
    request: AdminRequest,
    action: string,
    fallbackTarget: AuditTarget,
    run: () => Promise<ActionResult<T>>,
    options: { sensitive?: boolean; risk?: 'low' | 'medium' | 'high' } = {},
  ): Promise<T> {
    const base = {
      actor: { id: request.admin.id, email: request.admin.email },
      action,
      req: request,
      risk: options.risk ?? 'medium',
    } as const;
    try {
      if (options.sensitive) await this.stepUp.assertFresh(request.admin);
      const done = await run();
      void this.audit.record({
        ...base,
        target: done.target,
        before: done.before,
        after: done.after,
        details: done.details,
        outcome: 'done',
      });
      return done.result;
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 500;
      const reason =
        error instanceof HttpException
          ? this.sentence(error)
          : 'It failed on the server.';
      const label =
        fallbackTarget.label ??
        (fallbackTarget.type === 'user' && fallbackTarget.id
          ? await this.admin.personLabel(fallbackTarget.id)
          : null);
      void this.audit.record({
        ...base,
        target: { ...fallbackTarget, label },
        outcome: status < 500 ? 'refused' : 'failed',
        reason,
      });
      throw error;
    }
  }

  private sentence(error: HttpException): string {
    const body = error.getResponse();
    if (typeof body === 'string') return body;
    const message = (body as { message?: unknown }).message;
    return Array.isArray(message)
      ? message.join(' ')
      : typeof message === 'string'
        ? message
        : error.message;
  }

  /** Who is signed in, whether they can confirm sensitive actions, and until when the current confirmation lasts. The panel calls this first and shows nothing until it answers. */
  @Get('me')
  async me(@Req() request: AdminRequest) {
    return {
      id: request.admin.id,
      email: request.admin.email,
      username: request.admin.username,
      full_name: request.admin.full_name,
      role: request.admin.role,
      two_factor_enabled: await this.stepUp.twoFactorEnabled(request.admin.id),
      confirmed_until: await this.stepUp.confirmedUntil(request.admin),
    };
  }

  /** A code from the administrator's authenticator opens five minutes in which this session may make sensitive changes. */
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  async confirm(@Req() request: AdminRequest, @Body() body: ConfirmDto) {
    const entry = {
      actor: { id: request.admin.id, email: request.admin.email },
      action: 'admin.confirm',
      target: {
        type: 'admin',
        id: request.admin.id,
        label: request.admin.email,
      },
      req: request,
      risk: 'medium',
    } as const;
    try {
      const until = await this.stepUp.confirm(request.admin, body.code);
      void this.audit.record({
        ...entry,
        outcome: 'done',
        details: { confirmed_until: until },
      });
      return { confirmed_until: until };
    } catch (error) {
      void this.audit.record({
        ...entry,
        outcome: 'refused',
        reason:
          error instanceof HttpException ? this.sentence(error) : 'It failed.',
      });
      throw error;
    }
  }

  /** Ends the current confirmation before its five minutes are up. */
  @Delete('confirm')
  @HttpCode(HttpStatus.OK)
  async unconfirm(@Req() request: AdminRequest) {
    await this.stepUp.forget(request.admin);
    return { confirmed_until: null };
  }

  @Get('overview')
  overview() {
    return this.admin.overview();
  }

  @Get('health')
  health() {
    return this.admin.health();
  }

  @Get('people')
  people(
    @Query('q') q?: string,
    @Query('plan') plan?: string,
    @Query('sort') sort?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.admin.people({
      q: q?.slice(0, 120),
      plan: plan && /^[a-z_]{1,32}$/.test(plan) ? plan : undefined,
      sort: isPersonSort(sort) ? sort : undefined,
      page: int(page, 1, 1, 100_000),
      limit: int(limit, 50, 1, 200),
    });
  }

  /** One person's account. Opening it is recorded, so "who looked at this account" has an answer. */
  @Get('people/:id')
  async person(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const result = await this.admin.person(id);
    void this.audit.record({
      actor: { id: request.admin.id, email: request.admin.email },
      action: 'admin.person.view',
      target: {
        type: 'user',
        id,
        label: `${result.person.full_name} <${result.person.email}>`,
      },
      req: request,
    });
    return result;
  }

  @Delete('people/:id/sessions/:sessionId')
  endSession(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.change(
      request,
      'admin.person.session.end',
      { type: 'user', id },
      () => this.actions.endSession(request.admin, id, sessionId),
    );
  }

  @Delete('people/:id/sessions')
  endAllSessions(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.change(
      request,
      'admin.person.session.end_all',
      { type: 'user', id },
      () => this.actions.endAllSessions(request.admin, id),
    );
  }

  /** For someone locked out of their authenticator. Needs a fresh confirmation. */
  @Delete('people/:id/two-factor')
  resetTwoFactor(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.change(
      request,
      'admin.person.two_factor.reset',
      { type: 'user', id },
      () => this.actions.resetTwoFactor(request.admin, id),
      { sensitive: true, risk: 'high' },
    );
  }

  /** Deletes the account forever. Needs a fresh confirmation and the person's address typed out. */
  @Delete('people/:id')
  deletePerson(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DeleteAccountDto,
  ) {
    return this.change(
      request,
      'admin.person.delete',
      { type: 'user', id },
      () => this.actions.deleteAccount(request.admin, id, body.confirm),
      { sensitive: true, risk: 'high' },
    );
  }

  /** Suspends the account: no sign-in, every session and live connection ended at once. Needs a fresh confirmation and a reason. */
  @Post('people/:id/suspension')
  @HttpCode(HttpStatus.OK)
  suspend(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SuspendDto,
  ) {
    return this.change(
      request,
      'admin.person.suspend',
      { type: 'user', id },
      () => this.actions.suspend(request.admin, id, body.reason),
      { sensitive: true, risk: 'high' },
    );
  }

  @Delete('people/:id/suspension')
  liftSuspension(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.change(
      request,
      'admin.person.unsuspend',
      { type: 'user', id },
      () => this.actions.liftSuspension(request.admin, id),
      { sensitive: true, risk: 'high' },
    );
  }

  /** Sets or changes what this account may do beyond or below its plan. Needs a fresh confirmation. */
  @Put('people/:id/plan-override')
  setOverride(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: PlanOverrideDto,
  ) {
    return this.change(
      request,
      'admin.person.plan_override.set',
      { type: 'user', id },
      () => this.actions.setOverride(request.admin, id, body),
      { sensitive: true, risk: 'high' },
    );
  }

  @Delete('people/:id/plan-override')
  clearOverride(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.change(
      request,
      'admin.person.plan_override.clear',
      { type: 'user', id },
      () => this.actions.clearOverride(request.admin, id),
      { sensitive: true, risk: 'high' },
    );
  }

  /** The root administrator and the administrators it granted. */
  @Get('admins')
  admins() {
    return this.admin.admins();
  }

  /** Makes an account an administrator. The root administrator only, with a fresh confirmation. */
  @Post('admins')
  @HttpCode(HttpStatus.OK)
  async grantAdmin(@Req() request: AdminRequest, @Body() body: GrantAdminDto) {
    await this.change(
      request,
      'admin.admins.grant',
      { type: 'admin', id: null, label: body.email },
      () => this.actions.grantAdmin(request.admin, body.email),
      { sensitive: true, risk: 'high' },
    );
    return this.admin.admins();
  }

  @Delete('admins/:id')
  async revokeAdmin(
    @Req() request: AdminRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.change(
      request,
      'admin.admins.revoke',
      { type: 'user', id },
      () => this.actions.revokeAdmin(request.admin, id),
      { sensitive: true, risk: 'high' },
    );
    return this.admin.admins();
  }

  @Get('access')
  accessState() {
    return this.admin.accessState();
  }

  /** Who may sign up and sign in. Needs a fresh confirmation. */
  @Put('access')
  setAccess(@Req() request: AdminRequest, @Body() body: AccessDto) {
    return this.change(
      request,
      'admin.access.update',
      {
        type: 'platform_setting',
        id: 'sign_up_access',
        label: 'Who may sign up',
      },
      async () => {
        if (request.admin.role !== 'root')
          throw new ForbiddenException(ROOT_ONLY_IN_PANEL);
        const before = await this.access.policy();
        const after = await this.access.set(
          body.mode,
          body.domains ?? [],
          request.admin.id,
        );
        return {
          result: await this.admin.accessState(),
          target: {
            type: 'platform_setting',
            id: 'sign_up_access',
            label: 'Who may sign up',
          },
          before: { mode: before.mode, domains: before.domains },
          after: { mode: after.mode, domains: after.domains },
        };
      },
      { sensitive: true, risk: 'high' },
    );
  }

  @Get('assistant')
  assistant(@Query('days') days?: string) {
    return this.admin.assistant(int(days, 30, 7, 90));
  }

  @Get('invitations')
  invitations(@Query('status') status?: string) {
    return this.admin.invitations(status === 'all' ? 'all' : 'pending');
  }

  @Get('mail')
  mail(@Req() request: AdminRequest) {
    return this.admin.mail(request.admin.email);
  }

  /** Sends one short message to the administrator's own address; there is no way to name another. */
  @Post('mail/test')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  async testMail(@Req() request: AdminRequest) {
    const result = await this.change(
      request,
      'admin.mail.test',
      { type: 'mail', id: 'test', label: request.admin.email },
      () => this.actions.sendTestMail(request.admin),
      { risk: 'low' },
    );
    return { ...result, ...this.admin.mail(request.admin.email) };
  }

  /** What Resend reported about the mail Axya sent over the last `days` days (7 to 90, 30 by default): counts, rates, a series by day, and whether the webhook is set up. */
  @Get('mail/summary')
  mailSummary(@Query('days') days?: string) {
    return this.mailEvents.summary(int(days, 30, 7, 90));
  }

  @Get('mail/events')
  mailEventList(
    @Query('type') type?: string,
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.mailEvents.events({
      type,
      q,
      page: int(page, 1, 1, 100_000),
      limit: int(limit, 50, 1, 200),
    });
  }

  @Get('mail/suppressions')
  mailSuppressions(
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.mailEvents.suppressions({
      q,
      page: int(page, 1, 1, 100_000),
      limit: int(limit, 50, 1, 200),
    });
  }

  /** Lets mail go to an address that bounced, reported spam, or was suppressed. */
  @Delete('mail/suppressions/:address')
  liftSuppression(
    @Req() request: AdminRequest,
    @Param('address') address: string,
  ) {
    const key = address.slice(0, 320);
    return this.change(
      request,
      'admin.mail.suppression.lift',
      { type: 'mail', id: key, label: key },
      () => this.mailEvents.lift(key),
      { risk: 'low' },
    );
  }

  @Get('audit')
  auditLog(
    @Query('actor') actor?: string,
    @Query('action') action?: string,
    @Query('outcome') outcome?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.admin.audit({
      actor: actor?.slice(0, 120),
      action: action && /^[a-z0-9_.]{1,100}$/.test(action) ? action : undefined,
      outcome:
        outcome === 'done' || outcome === 'refused' || outcome === 'failed'
          ? outcome
          : undefined,
      from: date(from),
      to: date(to),
      page: int(page, 1, 1, 100_000),
      limit: int(limit, 50, 1, 200),
    });
  }

  @Get('system')
  system() {
    return this.admin.system();
  }
}
