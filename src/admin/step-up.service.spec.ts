import type { ConfigService } from '@nestjs/config';
import * as speakeasy from 'speakeasy';
import { TwoFactorService } from '../auth/two-factor.service';
import type { PrismaService } from '../prisma/prisma.service';
import { CONFIRMATION_MS, StepUpService } from './step-up.service';
import { AttemptCounter } from '../common/attempt-counter';

const twoFactor = new TwoFactorService({
  get: () => undefined,
} as unknown as ConfigService);
const secret = speakeasy.generateSecret({ length: 20 }).base32;
const codeAt = (ms: number) =>
  speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(ms / 1000) });

type SecurityRow = {
  two_factor_enabled: boolean;
  two_factor_secret: string | null;
  step_up_wrong: number;
  step_up_wrong_until: Date | null;
  step_up_used_code: string | null;
  step_up_used_until: Date | null;
};

/** The two rows the service reads and writes, shared by every copy made over it, as one database is. */
function database(enabled = true) {
  const security: SecurityRow = {
    two_factor_enabled: enabled,
    two_factor_secret: enabled ? secret : null,
    step_up_wrong: 0,
    step_up_wrong_until: null,
    step_up_used_code: null,
    step_up_used_until: null,
  };
  const sessions = new Map<
    string,
    { user_id: string; step_up_until: Date | null }
  >([
    ['session-a', { user_id: admin.id, step_up_until: null }],
    ['session-b', { user_id: admin.id, step_up_until: null }],
  ]);
  const matchesUsed = (where: { OR?: Record<string, unknown>[] }) =>
    !where.OR ||
    where.OR.some((clause) => {
      if ('step_up_used_code' in clause && clause.step_up_used_code === null)
        return security.step_up_used_code === null;
      if ('step_up_used_code' in clause)
        return (
          security.step_up_used_code !==
          (clause.step_up_used_code as { not: string }).not
        );
      const lte = (clause.step_up_used_until as { lte: Date }).lte;
      return !security.step_up_used_until || security.step_up_used_until <= lte;
    });
  const prisma = {
    userSecurity: {
      findUnique: jest.fn(() => Promise.resolve({ ...security })),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { OR?: Record<string, unknown>[] };
          data: Partial<SecurityRow>;
        }) => {
          if (!matchesUsed(where)) return Promise.resolve({ count: 0 });
          Object.assign(security, data);
          return Promise.resolve({ count: 1 });
        },
      ),
    },
    userSession: {
      findFirst: jest.fn(
        ({ where }: { where: { id: string; user_id: string } }) => {
          const row = sessions.get(where.id);
          return Promise.resolve(
            row && row.user_id === where.user_id
              ? { step_up_until: row.step_up_until }
              : null,
          );
        },
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string; user_id: string };
          data: { step_up_until: Date | null };
        }) => {
          const row = sessions.get(where.id);
          if (!row || row.user_id !== where.user_id)
            return Promise.resolve({ count: 0 });
          row.step_up_until = data.step_up_until;
          return Promise.resolve({ count: 1 });
        },
      ),
    },
  } as unknown as PrismaService;
  let now = Date.now();
  // Codes tried are counted for the account (auth/two-factor.service.ts); each database starts with none, on the same clock.
  twoFactor.attempts = new AttemptCounter(null);
  twoFactor.attempts.now = () => now;
  const copy = () => {
    const service = new StepUpService(prisma, twoFactor);
    service.now = () => now;
    return service;
  };
  return { copy, sessions, security, advance: (ms: number) => (now += ms) };
}

const admin = {
  id: '22222222-2222-4222-8222-222222222222',
  session_id: 'session-a',
};

describe('fresh confirmation for sensitive operator actions', () => {
  it('counts codes sent all at once before any is checked, so a stolen session cannot guess past the limit in parallel', async () => {
    const db = database();
    const check = jest.spyOn(twoFactor, 'verifyToken');
    check.mockClear();
    await Promise.allSettled(
      Array.from({ length: 20 }, () => db.copy().confirm(admin, '000000')),
    );
    expect(check.mock.calls.length).toBeLessThanOrEqual(5);
    check.mockRestore();
  });

  it('refuses until the session confirms, then allows for five minutes, and only that session', async () => {
    const db = database();
    const service = db.copy();
    await expect(service.assertFresh(admin)).rejects.toMatchObject({
      response: { code: 'confirm_required' },
    });
    await service.confirm(admin, codeAt(Date.now()));
    await expect(service.assertFresh(admin)).resolves.toBeUndefined();
    await expect(
      service.assertFresh({ ...admin, session_id: 'session-b' }),
    ).rejects.toMatchObject({ response: { code: 'confirm_required' } });
    db.advance(CONFIRMATION_MS + 1);
    await expect(service.assertFresh(admin)).rejects.toMatchObject({
      response: { code: 'confirm_required' },
    });
  });

  it('keeps a confirmation across a restart and on a second server copy, because it lives on the session row', async () => {
    const db = database();
    await db.copy().confirm(admin, codeAt(Date.now()));
    const restarted = db.copy();
    const other = db.copy();
    await expect(restarted.assertFresh(admin)).resolves.toBeUndefined();
    await expect(other.confirmedUntil(admin)).resolves.toBeInstanceOf(Date);
  });

  it('ends with its session: a session that is gone has no confirmation', async () => {
    const db = database();
    await db.copy().confirm(admin, codeAt(Date.now()));
    db.sessions.delete('session-a');
    await expect(db.copy().assertFresh(admin)).rejects.toMatchObject({
      response: { code: 'confirm_required' },
    });
  });

  it('cannot confirm, and refuses, when the administrator has no two-factor sign-in', async () => {
    const service = database(false).copy();
    await expect(service.confirm(admin, '123456')).rejects.toMatchObject({
      response: { code: 'two_factor_required' },
    });
    await expect(service.assertFresh(admin)).rejects.toMatchObject({
      response: { code: 'two_factor_required' },
    });
  });

  it('refuses a wrong code, a reused code (on another copy too), and stops after five wrong codes', async () => {
    const db = database();
    const right = codeAt(Date.now());
    const wrong = right === '000000' ? '111111' : '000000';
    await expect(db.copy().confirm(admin, wrong)).rejects.toThrow(
      'That code is not right',
    );
    await db.copy().confirm(admin, right);
    await expect(db.copy().confirm(admin, right)).rejects.toThrow(
      'already used',
    );
    for (let i = 0; i < 4; i++)
      await expect(db.copy().confirm(admin, wrong)).rejects.toThrow();
    await expect(
      db.copy().confirm(admin, codeAt(Date.now() + 30_000)),
    ).rejects.toThrow('Too many wrong codes');
    expect(db.security.step_up_wrong).toBe(5);
  });

  it('ends a confirmation on request', async () => {
    const db = database();
    const service = db.copy();
    await service.confirm(admin, codeAt(Date.now()));
    await service.forget(admin);
    await expect(service.confirmedUntil(admin)).resolves.toBeNull();
  });

  it('keeps a token without a session (outside production) in memory only', async () => {
    const db = database();
    const service = db.copy();
    const sessionless = { ...admin, session_id: null };
    await service.confirm(sessionless, codeAt(Date.now()));
    await expect(service.assertFresh(sessionless)).resolves.toBeUndefined();
    await expect(db.copy().confirmedUntil(sessionless)).resolves.toBeNull();
  });
});
