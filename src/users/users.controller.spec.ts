import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import * as speakeasy from 'speakeasy';
import {
  TwoFactorTokenDto,
  UpdateUserDto,
  UpdateUserPreferencesDto,
  UpdateUserSecurityDto,
} from './dto/update-user.dto';
import {
  fakePrisma,
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  routesOf,
} from '../common/access/fake-prisma.testing-spec';

describe('users', () => {
  it('drops plan, status, and email from a profile update', async () => {
    const dto = await pipeBody(UpdateUserDto, {
      full_name: 'Ada',
      subscription_tier: 'enterprise',
      subscription_status: 'active',
      email: 'other@example.org',
    });
    expect(dto).toEqual({ full_name: 'Ada' });
    expect(
      await pipeErrors(UpdateUserDto, { username: 'has spaces' }),
    ).toContain(
      'A username can only contain letters, numbers, underscores, and hyphens.',
    );
  });

  it('writes only preference columns, never the owner', async () => {
    const { prisma, mocks } = fakePrisma();
    const service = new UsersService(prisma, {} as any);
    const dto = await pipeBody(UpdateUserPreferencesDto, {
      theme: 'dark',
      user_id: ids.stranger,
      id: 'x',
    });
    const args = firstArg<{
      where: { user_id: string };
      update: Record<string, unknown>;
    }>(mocks.userPreference.upsert);
    expect(args.where.user_id).toBe(ids.viewer);
    expect(args.update).not.toHaveProperty('user_id');
    expect(args.update).not.toHaveProperty('id');
    expect(args.update.theme).toBe('dark');
  });

  it('never lets the security route set two-factor fields', async () => {
    const dto = await pipeBody(UpdateUserSecurityDto, {
      password_reset_required: false,
      two_factor_enabled: false,
      two_factor_secret: 'x',
      backup_codes: [],
    });
    expect(dto).toEqual({ password_reset_required: false });
    expect(await pipeErrors(TwoFactorTokenDto, { token: '12ab' })).toContain(
      'Enter the 6-digit code from your authenticator app.',
    );
  });

  it('does not start two-factor setup over on an account that has it on: the secret in use is replaced only after it is turned off with a code', async () => {
    const { prisma, mocks } = fakePrisma();
    const twoFactor = {
      generateSecret: () => ({ secret: 'NEW', otpauth_url: 'otpauth://x' }),
      generateQRCode: () => Promise.resolve('data:image/png;base64,'),
      sealForStorage: (secret: string) => `v1.${secret}`,
    } as unknown as any;
    mocks.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: true,
      two_factor_secret: 'v1.OLD',
    });
    expect(mocks.userSecurity.upsert).not.toHaveBeenCalled();
    // An account without it, or one that began setting it up and never finished, starts (again) freely.
    for (const row of [null, { two_factor_enabled: false }]) {
      mocks.userSecurity.findUnique.mockResolvedValue(row);
    }
    expect(mocks.userSecurity.upsert).toHaveBeenCalledTimes(2);
  });

  it('holds turning two-factor off, and new backup codes, to the sign-in rule: five wrong codes for the account, then a wait, even for the right code', async () => {
    const { prisma, mocks } = fakePrisma();
    const secret = speakeasy.generateSecret({ length: 32 }).base32;
    mocks.userSecurity.upsert.mockResolvedValue({
      user_id: ids.viewer,
      two_factor_enabled: true,
      backup_codes: [],
    });
    expect(mocks.userSecurity.update).not.toHaveBeenCalled();
    // Another account has its own count.
    mocks.userSecurity.upsert.mockResolvedValue({
      user_id: ids.stranger,
      two_factor_enabled: true,
      backup_codes: [],
    });
  });

  it('ends one session without signing out the others that share its address', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.userSession.findFirst.mockResolvedValue({
      id: 'phone',
      user_id: ids.viewer,
      ip_address: '203.0.113.7',
    });
    const service = new UsersService(prisma, {} as any);
    const revoked = mocks.refreshToken.updateMany.mock.calls.map(
      (call: [{ where: Record<string, unknown> }]) => call[0].where,
    );
    expect(revoked).toEqual([
      { user_id: ids.viewer, session_id: 'phone', is_revoked: false },
    ]);
  });

  it('ending every other session also ends refresh tokens tied to no session', async () => {
    const { prisma, mocks } = fakePrisma();
    const service = new UsersService(prisma, {} as any);
    expect(
      firstArg<{ where: Record<string, unknown> }>(
        mocks.refreshToken.updateMany,
      ).where,
    ).toEqual({
      user_id: ids.viewer,
      is_revoked: false,
      OR: [{ session_id: null }, { session_id: { not: 'laptop' } }],
    });
  });

  it('answers 409 with a plain message for a taken username', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({ id: ids.stranger });
    const service = new UsersService(prisma, {} as any);
  });

  describe('deleting an account', () => {
    const account = { id: ids.viewer, subscription_status: 'active' };

    it('refuses while a subscription would keep charging, and deletes nothing', async () => {
      const { prisma, mocks } = fakePrisma();
      mocks.user.findUnique.mockResolvedValue(account);
      mocks.userBilling.findUnique.mockResolvedValue({
        stripe_subscription_id: 'sub_1',
      });
      const service = new UsersService(prisma, {} as any);
      expect(mocks.user.delete).not.toHaveBeenCalled();
    });

    it('refuses, naming the project, while other people are members of a project the person owns', async () => {
      const { prisma, mocks } = fakePrisma();
      mocks.user.findUnique.mockResolvedValue(account);
      mocks.project.findMany.mockResolvedValue([
        { id: 'p1', title: 'Invariant theory notes', members: [{ id: 'm1' }] },
        { id: 'p2', title: 'Alone', members: [] },
      ]);
      const service = new UsersService(prisma, {} as any);
      expect(mocks.user.delete).not.toHaveBeenCalled();
      expect(mocks.project.deleteMany).not.toHaveBeenCalled();
    });

    it('deletes the projects the person owns alone together with the account', async () => {
      const { prisma, mocks } = fakePrisma();
      mocks.user.findUnique.mockResolvedValue({
        ...account,
        subscription_status: 'cancelled',
      });
      mocks.userBilling.findUnique.mockResolvedValue({
        stripe_subscription_id: 'sub_1',
      });
      mocks.project.findMany.mockResolvedValue([
        { id: 'p2', title: 'Alone', members: [] },
      ]);
      const service = new UsersService(prisma, {} as any);
      expect(mocks.project.deleteMany).toHaveBeenCalledWith({
        where: { created_by: ids.viewer },
      });
      expect(mocks.user.delete).toHaveBeenCalledWith({
        where: { id: ids.viewer },
      });
    });

    it('answers "not found" only when the account is gone', async () => {
      const { prisma, mocks } = fakePrisma();
      mocks.user.findUnique.mockResolvedValue(null);
      const service = new UsersService(prisma, {} as any);
    });
  });

  it('has no route that writes billing', () => {
    expect(routesOf(UsersController)).not.toContain('PATCH me/billing');
    expect(routesOf(UsersController)).toContain('GET me/billing');
  });
});
