/**
 * The operators' panel's account work that needed columns: suspending an account (it cannot sign in, its sessions and streams end, it is told why and where to write), administrators granted by the root administrator, plan overrides checked against the plan table, and the contributors kept on a note's versions.
 */
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import type { EmailService } from '../common/email/email.service';
import type { AuditService } from '../audit/audit.service';
import type { UsersService } from '../users/users.service';
import type { NotificationStream } from '../notifications/notification-stream.service';
import type { NotificationTriggers } from '../notifications/notification-triggers.service';
import { AuthService } from '../auth/auth.service';
import type { OtpService } from '../auth/otp.service';
import type { TwoFactorService } from '../auth/two-factor.service';
import type { AccessPolicyService } from '../auth/access-policy.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { contributorsOf } from '../panels/panels.service';
import { AdminActionsService, validOverride } from './admin-actions.service';
import { AdminGuard, type AdminActor } from './admin.guard';

const ROOT = 'root@axya.org';
const anyDate: unknown = expect.any(Date);
const root: AdminActor = {
  id: 'r0000000-0000-4000-8000-000000000000',
  email: ROOT,
  username: 'root',
  full_name: 'Root',
  session_id: 's-root',
  role: 'root',
};
const granted: AdminActor = {
  id: 'a0000000-0000-4000-8000-000000000000',
  email: 'kovalevskaya@axya.org',
  username: 'kovalevskaya',
  full_name: 'Sofia Kovalevskaya',
  session_id: 's-adm',
  role: 'admin',
};
const gauss = {
  id: 'g0000000-0000-4000-8000-000000000000',
  email: 'gauss@axya.org',
  username: 'gauss',
  full_name: 'Carl Friedrich Gauss',
  subscription_tier: 'pro',
  subscription_status: 'active',
  created_at: new Date(),
  suspended_at: null as Date | null,
  admin_granted_at: null as Date | null,
};
const config = {
  get: (name: string) =>
    name === 'ADMIN_EMAIL'
      ? ROOT
      : name === 'NODE_ENV'
        ? 'test'
        : 'a-test-secret-that-is-long-enough',
} as unknown as ConfigService;

function actions(person: Record<string, unknown> = gauss) {
  const { prisma, mocks } = fakePrisma();
  mocks.user.findUnique.mockResolvedValue(person);
  mocks.user.findFirst.mockResolvedValue(person);
  mocks.userSession.count.mockResolvedValue(3);
  const users = {
    deleteAllUserSessions: jest.fn().mockResolvedValue(undefined),
  };
  const stream = { closeFor: jest.fn() };
  const notify = {
    suspended: jest.fn().mockResolvedValue(undefined),
    twoFactorChanged: jest.fn(),
  };
  const service = new AdminActionsService(
    prisma,
    users as unknown as UsersService,
    { send: jest.fn() } as unknown as EmailService,
    config,
    stream as unknown as NotificationStream,
    notify as unknown as NotificationTriggers,
  );
  return { service, mocks, users, stream, notify };
}

describe('suspending an account', () => {
  it('suspends with a reason, ends every session and stream at once, and tells the person', async () => {
    const { service, mocks, users, stream, notify } = actions();
    const done = await service.suspend(
      root,
      gauss.id,
      'Repeated abuse of shared chats',
    );
    expect(mocks.user.update).toHaveBeenCalledWith({
      where: { id: gauss.id },
      data: {
        suspended_at: anyDate,
        suspended_reason: 'Repeated abuse of shared chats',
        suspended_by: root.id,
      },
    });
    expect(users.deleteAllUserSessions).toHaveBeenCalledWith(gauss.id);
    expect(stream.closeFor).toHaveBeenCalledWith(gauss.id, 'account');
    expect(notify.suspended).toHaveBeenCalledWith({ userId: gauss.id });
    expect(done.result).toEqual({ suspended: true, sessions_ended: 3 });
    expect(done.after).toMatchObject({ suspended: true, sessions: 0 });
  });

  it('refuses the root administrator, oneself, and another administrator unless the root does it', async () => {
    await expect(
      actions({ ...gauss, email: ROOT }).service.suspend(
        granted,
        gauss.id,
        'x x x',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      actions({ ...gauss, id: granted.id }).service.suspend(
        granted,
        granted.id,
        'x x x',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const admin = { ...gauss, admin_granted_at: new Date() };
    await expect(
      actions(admin).service.suspend(granted, gauss.id, 'x x x'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      actions(admin).service.suspend(root, gauss.id, 'x x x'),
    ).resolves.toBeDefined();
  });

  it('lifts a suspension, and says when there is none to lift', async () => {
    await expect(
      actions().service.liftSuspension(root, gauss.id),
    ).rejects.toMatchObject({ status: 409 });
    const { service, mocks } = actions({ ...gauss, suspended_at: new Date() });
    await service.liftSuspension(root, gauss.id);
    expect(mocks.user.update).toHaveBeenCalledWith({
      where: { id: gauss.id },
      data: { suspended_at: null, suspended_reason: null, suspended_by: null },
    });
  });

  it('refuses every request with a token the account still holds, saying where to write', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      id: gauss.id,
      email: gauss.email,
      username: 'gauss',
      suspended_at: new Date(),
    });
    const strategy = new JwtStrategy(prisma, config);
    await expect(
      strategy.validate({
        sub: gauss.id,
        email: gauss.email,
        username: 'gauss',
        typ: 'access',
      }),
    ).rejects.toMatchObject({
      status: 401,
      response: {
        code: 'account_suspended',
        message: expect.stringContaining('contact@') as unknown,
      },
    });
  });

  it('refuses to sign in before any code is mailed, and refuses a refresh', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      ...gauss,
      suspended_at: new Date(),
    });
    const otp = { sendOtp: jest.fn(), verifyOtp: jest.fn() };
    const auth = new AuthService(
      prisma,
      new JwtService({ secret: 'a-test-secret-that-is-long-enough' }),
      otp as unknown as OtpService,
      {} as TwoFactorService,
      { assertAllowed: jest.fn() } as unknown as AccessPolicyService,
    );
    await expect(
      auth.initiateLogin({ email: gauss.email }),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'account_suspended' },
    });
    expect(otp.sendOtp).not.toHaveBeenCalled();
    mocks.refreshToken.findFirst.mockResolvedValue({
      id: 't',
      session_id: 's',
      user: { ...gauss, suspended_at: new Date() },
    });
    await expect(
      auth.refreshToken('a-token', { headers: {} } as Request),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.refreshToken.update).not.toHaveBeenCalled();
  });
});

describe('administrators granted by the root administrator', () => {
  function guardFor(user: { id: string; email: string }, row: unknown) {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue(row);
    const guard = new AdminGuard(
      config,
      { record: jest.fn() } as unknown as AuditService,
      prisma,
    );
    const request: Record<string, unknown> = {
      user: { ...user, session_id: 's' },
      headers: {},
      method: 'GET',
      path: '/admin/me',
    };
    const context = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => ({ setHeader: jest.fn() }),
      }),
    } as unknown as ExecutionContext;
    return { pass: () => guard.canActivate(context), request };
  }

  it('lets the root administrator and a granted one in, with their role, and nobody else', async () => {
    const asRoot = guardFor({ id: root.id, email: ROOT }, null);
    await expect(asRoot.pass()).resolves.toBe(true);
    expect(asRoot.request.admin).toMatchObject({ role: 'root' });
    const asGranted = guardFor(
      { id: granted.id, email: granted.email },
      { admin_granted_at: new Date(), suspended_at: null },
    );
    await expect(asGranted.pass()).resolves.toBe(true);
    expect(asGranted.request.admin).toMatchObject({ role: 'admin' });
    await expect(
      guardFor(
        { id: gauss.id, email: gauss.email },
        { admin_granted_at: null, suspended_at: null },
      ).pass(),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      guardFor(
        { id: granted.id, email: granted.email },
        { admin_granted_at: new Date(), suspended_at: new Date() },
      ).pass(),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('grants and revokes for the root administrator only, and never removes the root', async () => {
    await expect(
      actions().service.grantAdmin(granted, gauss.email),
    ).rejects.toMatchObject({ status: 403 });
    const { service, mocks } = actions();
    await service.grantAdmin(root, gauss.email);
    expect(mocks.user.update).toHaveBeenCalledWith({
      where: { id: gauss.id },
      data: { admin_granted_at: anyDate, admin_granted_by: root.id },
    });
    await expect(
      actions({ ...gauss, admin_granted_at: new Date() }).service.grantAdmin(
        root,
        gauss.email,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      actions({ ...gauss, email: ROOT }).service.revokeAdmin(root, gauss.id),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      actions({ ...gauss, admin_granted_at: new Date() }).service.revokeAdmin(
        granted,
        gauss.id,
      ),
    ).rejects.toMatchObject({ status: 403 });
    const revoke = actions({ ...gauss, admin_granted_at: new Date() });
    await revoke.service.revokeAdmin(root, gauss.id);
    expect(revoke.mocks.user.update).toHaveBeenCalledWith({
      where: { id: gauss.id },
      data: { admin_granted_at: null, admin_granted_by: null },
    });
  });
});

describe('plan overrides from the panel', () => {
  it('accepts only the limit and entitlement names of the plan table, with sensible values', () => {
    expect(
      validOverride({
        limits: { messages: 5000, upload_bytes: null },
        entitlements: { fusion_models: true },
        note: ' Research group ',
        expires_at: '2099-01-01T00:00:00Z',
      }),
    ).toEqual({
      limits: { messages: 5000, upload_bytes: null },
      entitlements: { fusion_models: true },
      note: 'Research group',
      expires_at: new Date('2099-01-01T00:00:00Z'),
    });
    expect(() => validOverride({ limits: { tokens: 5 } })).toThrow(
      'no limit named tokens',
    );
    expect(() => validOverride({ limits: { messages: -1 } })).toThrow(
      'whole number',
    );
    expect(() => validOverride({ limits: { messages: 2.5 } })).toThrow(
      'whole number',
    );
    expect(() => validOverride({ entitlements: { teleport: true } })).toThrow(
      'no entitlement named teleport',
    );
    expect(() => validOverride({ entitlements: { tools: 'yes' } })).toThrow(
      'on or off',
    );
    expect(() => validOverride({})).toThrow('at least one');
    expect(() =>
      validOverride({
        limits: { messages: 1 },
        expires_at: '2000-01-01T00:00:00Z',
      }),
    ).toThrow('in the future');
  });

  it('sets, changes, and clears one, recording who set it', async () => {
    const { service, mocks } = actions();
    mocks.planOverride.upsert.mockImplementation(
      ({ create }: { create: unknown }) => Promise.resolve(create),
    );
    const done = await service.setOverride(root, gauss.id, {
      limits: { messages: 100 },
    });
    expect(mocks.planOverride.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          user_id: gauss.id,
          set_by: root.id,
          limits: { messages: 100 },
        }) as unknown,
      }),
    );
    expect(done.before).toBeNull();
    await expect(service.clearOverride(root, gauss.id)).rejects.toMatchObject({
      status: 404,
    });
    mocks.planOverride.findUnique.mockResolvedValue({
      limits: { messages: 100 },
      entitlements: {},
      note: null,
      expires_at: null,
    });
    await service.clearOverride(root, gauss.id);
    expect(mocks.planOverride.delete).toHaveBeenCalledWith({
      where: { user_id: gauss.id },
    });
  });
});

describe('who typed in a version', () => {
  it('credits the person first and lists each contributor once', () => {
    expect(
      contributorsOf(
        'noether',
        ['gauss', 'noether'],
        ['riemann', null, 'gauss'],
      ),
    ).toEqual(['noether', 'gauss', 'riemann']);
    expect(contributorsOf(null, ['gauss'])).toEqual(['gauss']);
  });
});
