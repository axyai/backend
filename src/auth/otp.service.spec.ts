import { BadRequestException } from '@nestjs/common';
import type { EmailService } from '../common/email/email.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import { OtpService } from './otp.service';
import { AttemptCounter } from '../common/attempt-counter';

type Row = {
  id: string;
  email: string;
  purpose: string;
  otp: string;
  created_at: Date;
};

/** The otps table in memory, and a mail service that sends nothing. */
function setup() {
  const { prisma, mocks } = fakePrisma();
  let rows: Row[] = [];
  let next = 1;
  mocks.otp.create.mockImplementation(
    (args: { data: Omit<Row, 'id' | 'created_at'> }) => {
      const row = { id: String(next++), created_at: new Date(), ...args.data };
      rows.push(row);
      return Promise.resolve(row);
    },
  );
  mocks.otp.deleteMany.mockImplementation((args: { where: Partial<Row> }) => {
    rows = rows.filter(
      (row) =>
        !(row.email === args.where.email && row.purpose === args.where.purpose),
    );
    return Promise.resolve({ count: 0 });
  });
  mocks.otp.findFirst.mockImplementation((args: { where: Partial<Row> }) =>
    Promise.resolve(
      rows.find(
        (row) =>
          row.email === args.where.email &&
          row.purpose === args.where.purpose &&
          row.otp === args.where.otp,
      ) ?? null,
    ),
  );
  const service = new OtpService(prisma, {
    send: jest.fn().mockResolvedValue(true),
  } as unknown as EmailService);
  // Each test has its own count, as a fresh server would.
  service.attempts = new AttemptCounter(null);
  const code = () => rows[rows.length - 1].otp;
  const lookups = () => mocks.otp.findFirst.mock.calls.length;
  /** A six-digit code that is not the one stored. */
  const wrong = () => (code() === '111111' ? '222222' : '111111');
  return { service, code, wrong, lookups };
}

describe('sign-in codes', () => {
  const email = 'noether@example.org';

  afterEach(() => jest.useRealTimers());

  it('a new code does not buy more guesses: five wrong codes lock the address for fifteen minutes, whoever asks for another code', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-12T10:00:00Z') });
    const t = setup();
    await t.service.sendOtp(email, 'login');
    for (let i = 0; i < 5; i++)
      expect((await t.service.verifyOtp(email, t.wrong(), 'login')).valid).toBe(
        false,
      );
    // Anyone can ask for a code for any address (the route is public), so asking again must not start the count over.
    jest.advanceTimersByTime(21_000);
    await t.service.sendOtp(email, 'login');
    await expect(
      t.service.verifyOtp(email, t.wrong(), 'login'),
    ).rejects.toBeInstanceOf(BadRequestException);
    // Not even the right code passes while the address is locked.
    await expect(
      t.service.verifyOtp(email, t.code(), 'login'),
    ).rejects.toBeInstanceOf(BadRequestException);
    // After the lock, the code sent in the meantime is past its ten minutes; a fresh one works.
    jest.advanceTimersByTime(15 * 60_000);
    await t.service.sendOtp(email, 'login');
    expect((await t.service.verifyOtp(email, t.code(), 'login')).valid).toBe(
      true,
    );
  });

  it('guesses sent all at once are counted before any is checked: twenty at once reach the codes table five times at most', async () => {
    const t = setup();
    await t.service.sendOtp(email, 'login');
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        t.service.verifyOtp(email, t.wrong(), 'login'),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(t.lookups()).toBe(5);
  });

  it('the count holds across copies of the server that share a counter (Redis in production)', async () => {
    const shared = new AttemptCounter(null);
    const one = setup();
    const two = setup();
    one.service.attempts = shared;
    two.service.attempts = shared;
    await one.service.sendOtp(email, 'login');
    for (let i = 0; i < 5; i++)
      await (i % 2 ? one : two).service.verifyOtp(email, '000000', 'login');
    await expect(
      two.service.verifyOtp(email, '000000', 'login'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      one.service.verifyOtp(email, '000000', 'login'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a right code clears the count, and one address does not lock another', async () => {
    const t = setup();
    await t.service.sendOtp(email, 'login');
    for (let i = 0; i < 4; i++)
      await t.service.verifyOtp(email, t.wrong(), 'login');
    expect((await t.service.verifyOtp(email, t.code(), 'login')).valid).toBe(
      true,
    );
    await t.service.sendOtp('gauss@example.org', 'login');
    expect(
      (await t.service.verifyOtp('gauss@example.org', t.code(), 'login')).valid,
    ).toBe(true);
  });
});

describe('limits on sending codes', () => {
  const email = 'mirzakhani@example.org';

  afterEach(() => jest.useRealTimers());

  it('sends one address at most five codes an hour, whoever asks, and says how long to wait', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-13T09:00:00Z') });
    const { service } = setup();
    for (let i = 0; i < 5; i++) {
      await service.sendOtp(email, i % 2 ? 'register' : 'login');
      jest.advanceTimersByTime(21_000);
    }
    await expect(service.sendOtp(email, 'login')).rejects.toMatchObject({
      status: 429,
      response: {
        code: 'rate_limited',
        message:
          'Too many codes have been sent to this address. Try again in 60 minutes.',
      },
    });
    // Another address is not held back.
    await expect(
      service.sendOtp('noether@example.org', 'login'),
    ).resolves.toBeUndefined();
  });

  it('lets one connection ask for twenty codes an hour, then refuses it', async () => {
    const { service } = setup();
    for (let i = 0; i < 20; i++) await service.takeSender('203.0.113.7');
    await expect(service.takeSender('203.0.113.7')).rejects.toMatchObject({
      status: 429,
      response: { code: 'rate_limited' },
    });
    await expect(service.takeSender('198.51.100.4')).resolves.toBeUndefined();
  });

  it('words a long wait in hours', () => {
    const refusal = OtpService.tooMany(
      'Too many codes have been sent to this address.',
      23 * 60 * 60_000,
    );
    expect((refusal.getResponse() as { message: string }).message).toBe(
      'Too many codes have been sent to this address. Try again in 23 hours.',
    );
  });
});
