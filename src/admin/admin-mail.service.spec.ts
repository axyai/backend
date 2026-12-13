import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import type { PrismaService } from '../prisma/prisma.service';
import { AdminMailService } from './admin-mail.service';

function setup(env: Record<string, string> = {}) {
  const { mocks } = fakePrisma();
  const queryRaw = jest.fn().mockResolvedValue([]);
  // The fake answers every name as a model, so the raw query is put in front of it.
  const prisma = new Proxy(
    {},
    {
      get: (_target, name: string) =>
        name === '$queryRaw' ? queryRaw : mocks[name],
    },
  ) as unknown as PrismaService;
  const config = {
    get: (name: string) => env[name],
  } as unknown as ConfigService;
  const service = new AdminMailService(prisma, config);
  service.now = () => Date.UTC(2026, 10, 12, 15);
  return { mocks, queryRaw, service };
}

describe('the operators’ Mail page', () => {
  it('counts each kind, works out the rates, and fills every day of the window', async () => {
    const { mocks, queryRaw, service } = setup({
      RESEND_WEBHOOK_SECRET: 'whsec_x',
    });
    mocks.emailEvent.groupBy.mockResolvedValue([
      { type: 'sent', _count: { _all: 200 } },
      { type: 'delivered', _count: { _all: 190 } },
      { type: 'bounced', _count: { _all: 4 } },
      { type: 'complained', _count: { _all: 1 } },
      { type: 'opened', _count: { _all: 95 } },
    ]);
    queryRaw.mockResolvedValue([
      { day: '2026-11-12', type: 'sent', n: BigInt(7) },
      { day: '2026-11-12', type: 'bounced', n: BigInt(1) },
    ]);
    mocks.emailEvent.findFirst.mockResolvedValue({
      received_at: new Date(Date.UTC(2026, 10, 12, 14)),
    });
    mocks.emailSuppression.count.mockResolvedValue(2);
    const summary = await service.summary(30);
    expect(summary.webhook_configured).toBe(true);
    expect(summary.counts).toMatchObject({
      sent: 200,
      delivered: 190,
      bounced: 4,
      complained: 1,
      failed: 0,
    });
    expect(summary.rates).toEqual({
      delivered: 0.95,
      bounced: 0.02,
      complained: 0.0053,
      opened: 0.5,
    });
    expect(summary.suppressed).toBe(2);
    expect(summary.series).toHaveLength(30);
    expect(summary.series[0].day).toBe('2026-10-14');
    expect(summary.series.at(-1)).toEqual({
      day: '2026-11-12',
      sent: 7,
      delivered: 0,
      bounced: 1,
    });
  });

  it('gives no rate while nothing has been sent, and says the webhook is not set up', async () => {
    const { mocks, queryRaw, service } = setup();
    mocks.emailEvent.groupBy.mockResolvedValue([]);
    queryRaw.mockResolvedValue([]);
    mocks.emailSuppression.count.mockResolvedValue(0);
    const summary = await service.summary(7);
    expect(summary.webhook_configured).toBe(false);
    expect(summary.last_event_at).toBeNull();
    expect(summary.rates).toEqual({
      delivered: null,
      bounced: null,
      complained: null,
      opened: null,
    });
  });

  it('lifts a held-back address with what it was held back for, and refuses one that is not held back', async () => {
    const { mocks, service } = setup();
    mocks.emailSuppression.findUnique.mockResolvedValueOnce({
      address: 'gauss@example.org',
      reason: 'bounced',
      detail: 'Permanent',
    });
    await expect(service.lift(' Gauss@Example.org ')).resolves.toMatchObject({
      result: { lifted: true },
      target: { type: 'mail', id: 'gauss@example.org' },
      before: { reason: 'bounced', detail: 'Permanent' },
    });
    expect(mocks.emailSuppression.delete).toHaveBeenCalledWith({
      where: { address: 'gauss@example.org' },
    });
    await expect(service.lift('riemann@example.org')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('filters events by kind and by part of the address or subject', async () => {
    const { mocks, service } = setup();
    mocks.emailEvent.count.mockResolvedValue(0);
    mocks.emailEvent.findMany.mockResolvedValue([]);
    await service.events({ type: 'bounced', q: 'Noether', page: 2, limit: 50 });
    const args = (
      mocks.emailEvent.findMany.mock.calls[0] as [
        { where: unknown; skip: number },
      ]
    )[0];
    expect(args.where).toEqual({
      type: 'bounced',
      OR: [
        { recipient: { contains: 'noether' } },
        { subject: { contains: 'Noether', mode: 'insensitive' } },
      ],
    });
    expect(args.skip).toBe(50);
    await service.events({ type: 'anything', page: 1, limit: 50 });
    expect(
      (mocks.emailEvent.findMany.mock.calls[1] as [{ where: unknown }])[0]
        .where,
    ).toEqual({});
  });
});
