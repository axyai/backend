import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import * as speakeasy from 'speakeasy';
import { AuthService, hashRefreshToken } from './auth.service';
import type { JwtPayload } from './interfaces/auth.interface';
import type { OtpService } from './otp.service';
import { TwoFactorService } from './two-factor.service';
import { AttemptCounter } from '../common/attempt-counter';
import type { AccessPolicyService } from './access-policy.service';
import type { PrismaService } from '../prisma/prisma.service';

type Mocks = Record<string, Record<string, jest.Mock>>;

/** A stand-in for Prisma: every model method is a jest.fn that resolves to null unless a test says otherwise, and nothing connects to a database. The same object is returned twice: typed as the service for the code under test, and as plain mocks for the assertions. */
function fakePrisma(): { prisma: PrismaService; mocks: Mocks } {
  const models: Mocks = {};
  const mocks = new Proxy<Mocks>(
    {},
    {
      get: (_target, model: string) =>
        (models[model] ??= new Proxy({} as Record<string, jest.Mock>, {
          get: (methods, method: string) =>
            (methods[method] ??= jest.fn().mockResolvedValue(null)),
        })),
    },
  );
  return { prisma: mocks as unknown as PrismaService, mocks };
}

/** The first argument of a mock's first call, typed by the caller. */
function firstArg<T>(mock: jest.Mock): T {
  return (mock.mock.calls as unknown[][])[0][0] as T;
}

interface StoredToken {
  data: { token: string; user_id: string; session_id: string | null };
}

/** A two-factor service with a sealing secret, as a configured server has. */
const twoFactor = new TwoFactorService({
  get: (name: string) =>
    name === 'AI_KEY_SECRET' ? 'a-sealing-secret-of-at-least-32-chars' : 'test',
} as unknown as ConfigService);

/** Lets every address in, so these tests are about tokens and codes, not about who may sign up (access-policy.service.spec.ts covers that). */
const openAccess = {
  assertAllowed: jest.fn().mockResolvedValue(undefined),
} as unknown as AccessPolicyService;

const request = {
  headers: { 'user-agent': 'jest' },
  ip: '203.0.113.7',
} as unknown as Request;

const euler = {
  id: '0b0e7c1e-3d0b-4f0e-9a51-1f6c5d2a7e10',
  email: 'euler@axya.org',
  username: 'euler',
  full_name: 'Leonhard Euler',
  avatar_url: null,
  subscription_tier: 'free',
  subscription_status: 'active',
};

describe('AuthService tokens', () => {
  const jwt = new JwtService({ secret: 'a-test-secret-that-is-long-enough' });
  let prisma: Mocks;
  let otp: { verifyOtp: jest.Mock; sendOtp: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    const fake = fakePrisma();
    prisma = fake.mocks;
    // Signing in records the browser as a session row; the service reads the new row's id.
    prisma.userSession.create.mockResolvedValue({ id: 'session-1' });
    otp = { verifyOtp: jest.fn(), sendOtp: jest.fn() };
    service = new AuthService(
      fake.prisma,
      jwt,
      otp as unknown as OtpService,
      twoFactor,
      openAccess,
    );
  });

  it('marks the two tokens of a pair as access and refresh', async () => {
    const tokens = await service.generateTokens(euler, request);
    expect(jwt.decode<JwtPayload>(tokens.access_token).typ).toBe('access');
    expect(jwt.decode<JwtPayload>(tokens.refresh_token).typ).toBe('refresh');
    expect(jwt.decode<JwtPayload>(tokens.access_token).sub).toBe(euler.id);
  });

  it('stores the refresh token hashed, never as issued', async () => {
    const tokens = await service.generateTokens(euler, request);
    const stored = firstArg<StoredToken>(prisma.refreshToken.create).data;
    expect(stored.token).toBe(hashRefreshToken(tokens.refresh_token));
    expect(stored.token).not.toBe(tokens.refresh_token);
    expect(stored.user_id).toBe(euler.id);
  });

  it('exchanges a refresh token by its hash, still finds rows stored before hashing, and revokes the old row', async () => {
    prisma.refreshToken.findFirst.mockResolvedValue({
      id: 'row-1',
      user: euler,
    });
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    const tokens = await service.refreshToken('an-old-refresh-token', request);

    const where = firstArg<{
      where: { token: unknown; is_revoked: boolean };
    }>(prisma.refreshToken.findFirst).where;
    expect(where.token).toEqual({
      in: [hashRefreshToken('an-old-refresh-token'), 'an-old-refresh-token'],
    });
    expect(where.is_revoked).toBe(false);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', is_revoked: false },
      data: { is_revoked: true },
    });
    expect(jwt.decode<JwtPayload>(tokens.access_token).typ).toBe('access');
  });

  it('gives one new pair for one refresh token, even when it is sent twice at once', async () => {
    prisma.refreshToken.findFirst.mockResolvedValue({
      id: 'row-1',
      user: euler,
      session_id: 'session-1',
    });
    // The database: the row is revoked once; a second conditional revoke finds nothing to change.
    let live = true;
    const revoke = (args: { where: { is_revoked?: boolean } }) => {
      const changed = live && args.where.is_revoked === false;
      if (changed) live = false;
      return Promise.resolve({ count: changed ? 1 : 0 });
    };
    prisma.refreshToken.updateMany.mockImplementation(revoke);
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    prisma.refreshToken.update.mockImplementation(() => {
      live = false;
      return Promise.resolve({});
    });
    const both = await Promise.allSettled([
      service.refreshToken('one-token', request),
      service.refreshToken('one-token', request),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
  });

  it('does not open a new session for a token whose session was ended while it was refreshed', async () => {
    prisma.refreshToken.findFirst.mockResolvedValue({
      id: 'row-1',
      user: euler,
      session_id: 'session-ended',
    });
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    prisma.userSession.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.refreshToken('a-token', request)).rejects.toThrow(
      'Invalid or expired refresh token',
    );
    expect(prisma.userSession.create).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('refuses a refresh token that has no live row', async () => {
    prisma.refreshToken.findFirst.mockResolvedValue(null);
    await expect(service.refreshToken('unknown', request)).rejects.toThrow(
      'Invalid or expired refresh token',
    );
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('gives a new account its tokens through the same path as a sign-in', async () => {
    otp.verifyOtp.mockResolvedValue({
      valid: true,
      data: {
        email: euler.email,
        username: euler.username,
        full_name: euler.full_name,
      },
    });
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue(euler);

    const result = await service.verifyRegistration(
      {
        email: euler.email,
        username: euler.username,
        full_name: euler.full_name,
        otp: '123456',
      },
      request,
    );

    expect(jwt.decode<JwtPayload>(result.access_token).typ).toBe('access');
    expect(firstArg<StoredToken>(prisma.refreshToken.create).data.token).toBe(
      hashRefreshToken(result.refresh_token),
    );
  });

  it('opens a session at sign-in and ties both tokens and the stored refresh token to it', async () => {
    const tokens = await service.generateTokens(euler, request);
    expect(jwt.decode<JwtPayload>(tokens.access_token).sid).toBe('session-1');
    expect(jwt.decode<JwtPayload>(tokens.refresh_token).sid).toBe('session-1');
    expect(
      firstArg<StoredToken>(prisma.refreshToken.create).data.session_id,
    ).toBe('session-1');
  });

  it('keeps a refreshed pair in the session its old token belonged to', async () => {
    prisma.refreshToken.findFirst.mockResolvedValue({
      id: 'row-1',
      user: euler,
      session_id: 'session-7',
    });
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    const tokens = await service.refreshToken('an-old-refresh-token', request);
    expect(jwt.decode<JwtPayload>(tokens.access_token).sid).toBe('session-7');
    expect(prisma.userSession.create).not.toHaveBeenCalled();
    expect(
      firstArg<StoredToken>(prisma.refreshToken.create).data.session_id,
    ).toBe('session-7');
  });

  it('ends the session on logout, so its access token stops working', async () => {
    await service.logout(euler.id, 'a-refresh-token', 'session-7');
    expect(prisma.userSession.deleteMany).toHaveBeenCalledWith({
      where: { id: 'session-7', user_id: euler.id },
    });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { user_id: euler.id, session_id: 'session-7', is_revoked: false },
      data: { is_revoked: true },
    });
  });

  it('revokes a refresh token on logout whether it was stored hashed or as issued', async () => {
    await service.logout(euler.id, 'a-refresh-token');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: {
        user_id: euler.id,
        token: {
          in: [hashRefreshToken('a-refresh-token'), 'a-refresh-token'],
        },
      },
      data: { is_revoked: true },
    });
  });
});

describe('AuthService two-factor sign-in', () => {
  const jwt = new JwtService({ secret: 'a-test-secret-that-is-long-enough' });
  const secret = speakeasy.generateSecret({ length: 32 }).base32;
  const codeNow = () => speakeasy.totp({ secret, encoding: 'base32' });
  const backup = ['A1B2C3D4', 'E5F6A7B8'];
  let prisma: Mocks;
  let otp: { verifyOtp: jest.Mock; sendOtp: jest.Mock };
  let service: AuthService;

  const security = () => ({
    two_factor_enabled: true,
    two_factor_secret: twoFactor.sealForStorage(secret),
    backup_codes: twoFactor.hashBackupCodes(backup),
  });

  /** The email step, for an account with two-factor on. */
  async function challenge(): Promise<string> {
    const step = await service.verifyLogin(
      { email: euler.email, otp: '123456' },
      request,
    );
    if (!('two_factor_required' in step)) throw new Error('no challenge');
    return step.challenge_token;
  }

  beforeEach(() => {
    const fake = fakePrisma();
    prisma = fake.mocks;
    prisma.userSession.create.mockResolvedValue({ id: 'session-1' });
    prisma.user.findUnique.mockResolvedValue(euler);
    prisma.userSecurity.findUnique.mockResolvedValue(security());
    otp = {
      verifyOtp: jest.fn().mockResolvedValue({ valid: true }),
      sendOtp: jest.fn(),
    };
    // Each test has its own count, as a fresh server would.
    twoFactor.attempts = new AttemptCounter(null);
    service = new AuthService(
      fake.prisma,
      jwt,
      otp as unknown as OtpService,
      twoFactor,
      openAccess,
    );
  });

  it('gives a session from the email code alone when two-factor is off', async () => {
    prisma.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: false,
      two_factor_secret: null,
    });
    const result = await service.verifyLogin(
      { email: euler.email, otp: '123456' },
      request,
    );
    expect('access_token' in result).toBe(true);
  });

  it('gives a challenge, not a session, when two-factor is on', async () => {
    const step = await service.verifyLogin(
      { email: euler.email, otp: '123456' },
      request,
    );
    expect(step).toEqual({
      two_factor_required: true,
      challenge_token: expect.any(String) as string,
      expires_in: 300,
    });
    expect('access_token' in step).toBe(false);
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    expect(prisma.userSession.create).not.toHaveBeenCalled();
    const payload = jwt.decode<JwtPayload>(
      (step as { challenge_token: string }).challenge_token,
    );
    expect(payload.typ).toBe('two_factor');
  });

  it('opens the session when the challenge is answered with the authenticator code', async () => {
    const token = await challenge();
    const result = await service.verifyTwoFactor(
      { challenge_token: token, code: codeNow() },
      request,
    );
    expect(jwt.decode<JwtPayload>(result.access_token).typ).toBe('access');
    expect(result.user.email).toBe(euler.email);
  });

  it('refuses a challenge that was already used', async () => {
    const token = await challenge();
    await service.verifyTwoFactor(
      { challenge_token: token, code: codeNow() },
      request,
    );
    await expect(
      service.verifyTwoFactor(
        { challenge_token: token, code: codeNow() },
        request,
      ),
    ).rejects.toThrow('That sign-in ran out. Start again with your email.');
  });

  it('refuses a wrong code in words, and voids the challenge after five of them', async () => {
    const token = await challenge();
    for (let i = 0; i < 5; i++) {
      await expect(
        service.verifyTwoFactor(
          { challenge_token: token, code: '000000' },
          request,
        ),
      ).rejects.toThrow('That code is not right.');
    }
    await expect(
      service.verifyTwoFactor(
        { challenge_token: token, code: codeNow() },
        request,
      ),
    ).rejects.toThrow('Too many wrong codes.');
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('counts wrong codes for the account, not the challenge: a new email code does not buy five more guesses', async () => {
    for (let round = 0; round < 2; round++) {
      const token = await challenge();
      for (let i = 0; i < (round === 0 ? 5 : 1); i++)
        await service
          .verifyTwoFactor({ challenge_token: token, code: '000000' }, request)
          .catch(() => undefined);
    }
    const fresh = await challenge();
    await expect(
      service.verifyTwoFactor(
        { challenge_token: fresh, code: codeNow() },
        request,
      ),
    ).rejects.toThrow('Too many wrong codes.');
  });

  it('counts guesses sent all at once before any is checked', async () => {
    const check = jest.spyOn(twoFactor, 'verifyToken');
    check.mockClear();
    const token = await challenge();
    await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.verifyTwoFactor(
          { challenge_token: token, code: '000000' },
          request,
        ),
      ),
    );
    expect(check.mock.calls.length).toBeLessThanOrEqual(5);
    check.mockRestore();
  });

  it('opens one session for one challenge, even when it is answered twice at once', async () => {
    const token = await challenge();
    const both = await Promise.allSettled([
      service.verifyTwoFactor(
        { challenge_token: token, code: codeNow() },
        request,
      ),
      service.verifyTwoFactor(
        { challenge_token: token, code: codeNow() },
        request,
      ),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('takes a backup code as a person types it, and spends it', async () => {
    prisma.userSecurity.updateMany.mockResolvedValue({ count: 1 });
    const token = await challenge();
    const result = await service.verifyTwoFactor(
      { challenge_token: token, code: 'a1b2-c3d4' },
      request,
    );
    expect('access_token' in result).toBe(true);
    const spent = firstArg<{ data: { backup_codes: string[] } }>(
      prisma.userSecurity.updateMany,
    ).data.backup_codes;
    expect(spent).toEqual(twoFactor.hashBackupCodes(['E5F6A7B8']));
  });

  it('refuses a backup code that another request spent first', async () => {
    prisma.userSecurity.updateMany.mockResolvedValue({ count: 0 });
    const token = await challenge();
    await expect(
      service.verifyTwoFactor(
        { challenge_token: token, code: 'A1B2C3D4' },
        request,
      ),
    ).rejects.toThrow('That code is not right.');
  });

  it('refuses an access token or a made-up string offered as the challenge', async () => {
    const access = jwt.sign({ sub: euler.id, typ: 'access', jti: 'x' });
    for (const token of [access, 'not-a-token']) {
      await expect(
        service.verifyTwoFactor(
          { challenge_token: token, code: codeNow() },
          request,
        ),
      ).rejects.toThrow('That sign-in ran out. Start again with your email.');
    }
  });

  it('refuses a challenge for an account that has since turned two-factor off', async () => {
    const token = await challenge();
    prisma.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: false,
      two_factor_secret: null,
      backup_codes: [],
    });
    await expect(
      service.verifyTwoFactor(
        { challenge_token: token, code: codeNow() },
        request,
      ),
    ).rejects.toThrow('That sign-in ran out. Start again with your email.');
  });
});
