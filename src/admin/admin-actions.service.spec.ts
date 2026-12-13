import type { ConfigService } from '@nestjs/config';
import type { EmailService } from '../common/email/email.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import type { UsersService } from '../users/users.service';
import { AdminActionsService } from './admin-actions.service';
import type { AdminActor } from './admin.guard';

const admin: AdminActor = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'admin@axya.org',
  username: 'admin',
  full_name: 'Administrator',
  session_id: 's-admin',
  role: 'root',
};
const noether = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'noether@example.org',
  username: 'noether',
  full_name: 'Emmy Noether',
  subscription_tier: 'pro',
  subscription_status: 'active',
  created_at: new Date('2026-01-01T00:00:00Z'),
};

function setup() {
  const { prisma, mocks } = fakePrisma();
  mocks.user.findUnique.mockImplementation(
    ({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === noether.id
          ? noether
          : where.id === admin.id
            ? { ...noether, id: admin.id, email: admin.email }
            : null,
      ),
  );
  const users = {
    deleteUserSession: jest.fn().mockResolvedValue(undefined),
    deleteAllUserSessions: jest.fn().mockResolvedValue(undefined),
    deleteUser: jest.fn().mockResolvedValue(undefined),
  };
  const mail = { send: jest.fn().mockResolvedValue(true) };
  const config = {
    get: (name: string) => (name === 'ADMIN_EMAIL' ? admin.email : undefined),
  } as unknown as ConfigService;
  const service = new AdminActionsService(
    prisma,
    users as unknown as UsersService,
    mail as unknown as EmailService,
    config,
  );
  return { service, mocks, users, mail };
}

describe('what the operator can change', () => {
  it('ends one session through the same call Settings uses, with the session before as the record', async () => {
    const { service, mocks, users } = setup();
    mocks.userSession.findFirst.mockResolvedValue({
      id: 'session-1',
      device_name: 'macOS - Safari',
      browser: 'Safari',
      os: 'macOS',
      ip_address: '203.0.113.4',
      last_active: new Date(),
      created_at: new Date(),
    });
    const done = await service.endSession(admin, noether.id, 'session-1');
    expect(users.deleteUserSession).toHaveBeenCalledWith(
      noether.id,
      'session-1',
    );
    expect(done.result).toEqual({ ended: 1 });
    expect(done.before).toMatchObject({
      session: { id: 'session-1', browser: 'Safari' },
    });
    expect(done.target).toEqual({
      type: 'user',
      id: noether.id,
      label: 'Emmy Noether <noether@example.org>',
    });
  });

  it('says so when the session has already ended', async () => {
    const { service, users } = setup();
    await expect(service.endSession(admin, noether.id, 'gone')).rejects.toThrow(
      'already ended',
    );
    expect(users.deleteUserSession).not.toHaveBeenCalled();
  });

  it('ends every session and counts them', async () => {
    const { service, mocks, users } = setup();
    mocks.userSession.count.mockResolvedValue(3);
    const done = await service.endAllSessions(admin, noether.id);
    expect(users.deleteAllUserSessions).toHaveBeenCalledWith(noether.id);
    expect(done).toMatchObject({
      result: { ended: 3 },
      before: { sessions: 3 },
      after: { sessions: 0 },
    });
  });

  it('resets two-factor sign-in, removing the secret and backup codes, and keeps only counts in the record', async () => {
    const { service, mocks } = setup();
    mocks.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: true,
      two_factor_secret: 'v1.secret',
      backup_codes: ['a', 'b'],
    });
    const done = await service.resetTwoFactor(admin, noether.id);
    expect(mocks.userSecurity.update).toHaveBeenCalledWith({
      where: { user_id: noether.id },
      data: {
        two_factor_enabled: false,
        two_factor_secret: null,
        backup_codes: [],
      },
    });
    expect(done.before).toEqual({
      two_factor_enabled: true,
      backup_codes_remaining: 2,
    });
    expect(JSON.stringify(done)).not.toContain('v1.secret');
  });

  it('refuses to reset two-factor that is already off', async () => {
    const { service, mocks } = setup();
    mocks.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: false,
      two_factor_secret: null,
      backup_codes: [],
    });
    await expect(service.resetTwoFactor(admin, noether.id)).rejects.toThrow(
      'already off',
    );
  });

  it('deletes an account through the same call as Delete account, only with the address typed out', async () => {
    const { service, mocks, users } = setup();
    mocks.project.count.mockResolvedValue(0);
    mocks.chat.count.mockResolvedValue(4);
    mocks.userSession.count.mockResolvedValue(2);
    await expect(
      service.deleteAccount(admin, noether.id, 'noether'),
    ).rejects.toThrow('Type the person');
    expect(users.deleteUser).not.toHaveBeenCalled();
    const done = await service.deleteAccount(
      admin,
      noether.id,
      ' NOETHER@example.org ',
    );
    expect(users.deleteUser).toHaveBeenCalledWith(noether.id);
    expect(done.before).toMatchObject({
      email: noether.email,
      chats: 4,
      sessions: 2,
    });
  });

  it('refuses to delete someone who owns projects or holds a Stripe subscription', async () => {
    const { service, mocks, users } = setup();
    mocks.project.count.mockResolvedValue(2);
    await expect(
      service.deleteAccount(admin, noether.id, noether.email),
    ).rejects.toThrow('owns 2 projects');
    mocks.project.count.mockResolvedValue(0);
    mocks.userBilling.findUnique.mockResolvedValue({
      stripe_subscription_id: 'sub_123',
    });
    await expect(
      service.deleteAccount(admin, noether.id, noether.email),
    ).rejects.toThrow('Cancel it in Stripe first');
    expect(users.deleteUser).not.toHaveBeenCalled();
  });

  it("never acts on the administrator's own account, or on someone who does not exist", async () => {
    const { service, users } = setup();
    await expect(service.endAllSessions(admin, admin.id)).rejects.toThrow(
      'cannot be changed from the panel',
    );
    await expect(
      service.deleteAccount(admin, admin.id, admin.email),
    ).rejects.toThrow('cannot be changed from the panel');
    await expect(
      service.endAllSessions(admin, '99999999-9999-4999-8999-999999999999'),
    ).rejects.toThrow('no such person');
    expect(users.deleteAllUserSessions).not.toHaveBeenCalled();
    expect(users.deleteUser).not.toHaveBeenCalled();
  });

  it("sends the test message only to the administrator's own address", async () => {
    const { service, mail } = setup();
    const done = await service.sendTestMail(admin);
    expect(mail.send).toHaveBeenCalledTimes(1);
    expect(mail.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: admin.email, subject: 'Axya mail test' }),
    );
    expect(done.result).toEqual({ handled: true });
  });
});
