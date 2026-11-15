import { ConfigService } from '@nestjs/config';
import { JwtStrategy } from './jwt.strategy';
import type { PrismaService } from '../../prisma/prisma.service';

const user = { id: 'user-1', email: 'gauss@axya.org', username: 'gauss' };
const payload = { sub: user.id, email: user.email, username: user.username };

function strategyWith(found: unknown, nodeEnv = 'test') {
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(found) },
    userSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const config = {
    get: (name: string) =>
      name === 'NODE_ENV' ? nodeEnv : 'a-test-secret-that-is-long-enough',
  } as unknown as ConfigService;
  return {
    strategy: new JwtStrategy(prisma as unknown as PrismaService, config),
    prisma,
  };
}

describe('JwtStrategy', () => {
  it('accepts an access token of an account that exists', async () => {
    const { strategy } = strategyWith(user);
    await expect(
      strategy.validate({ ...payload, typ: 'access' }),
    ).resolves.toEqual({ ...user, session_id: null });
  });

  it('accepts a token whose session is still open, and says which session it is', async () => {
    const { strategy } = strategyWith({
      ...user,
      sessions: [{ id: 'session-1', last_active: new Date() }],
    });
    await expect(
      strategy.validate({ ...payload, typ: 'access', sid: 'session-1' }),
    ).resolves.toEqual({ ...user, session_id: 'session-1' });
  });

  it('refuses a token whose session was ended', async () => {
    const { strategy } = strategyWith({ ...user, sessions: [] });
    await expect(
      strategy.validate({ ...payload, typ: 'access', sid: 'session-1' }),
    ).rejects.toThrow('This session was ended. Sign in again.');
  });

  it('refreshes a stale "last active" time, and leaves a fresh one alone', async () => {
    const stale = strategyWith({
      ...user,
      sessions: [{ id: 'session-1', last_active: new Date(0) }],
    });
    await stale.strategy.validate({
      ...payload,
      typ: 'access',
      sid: 'session-1',
    });
    expect(stale.prisma.userSession.updateMany).toHaveBeenCalledTimes(1);

    const fresh = strategyWith({
      ...user,
      sessions: [{ id: 'session-1', last_active: new Date() }],
    });
    await fresh.strategy.validate({
      ...payload,
      typ: 'access',
      sid: 'session-1',
    });
    expect(fresh.prisma.userSession.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a token without a session in production, without looking anyone up', async () => {
    const { strategy, prisma } = strategyWith(user, 'production');
    await expect(
      strategy.validate({ ...payload, typ: 'access' }),
    ).rejects.toThrow('Sign in to continue.');
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a refresh token used to sign a request, without looking anyone up', async () => {
    const { strategy, prisma } = strategyWith(user);
    await expect(
      strategy.validate({ ...payload, typ: 'refresh' }),
    ).rejects.toThrow('Sign in to continue.');
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a token minted before tokens were typed', async () => {
    const { strategy } = strategyWith(user);
    await expect(strategy.validate(payload)).rejects.toThrow(
      'Sign in to continue.',
    );
  });

  it('refuses an access token whose account is gone', async () => {
    const { strategy } = strategyWith(null);
    await expect(
      strategy.validate({ ...payload, typ: 'access' }),
    ).rejects.toThrow();
  });

  it('refuses to start without a signing secret', () => {
    const config = { get: () => undefined } as unknown as ConfigService;
    expect(() => new JwtStrategy({} as PrismaService, config)).toThrow(
      'JWT_SECRET',
    );
  });
});
