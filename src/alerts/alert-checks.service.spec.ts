import type { ConfigService } from '@nestjs/config';
import type { ServiceCheck } from '../admin/service-health';
import type { PrismaService } from '../prisma/prisma.service';
import { AlertChecksService, type Finding } from './alert-checks.service';
import type { AlertsService } from './alerts.service';

const service = (
  id: ServiceCheck['id'],
  state: ServiceCheck['state'],
  detail: string | null = null,
): ServiceCheck => ({ id, name: id, state, ms: 1, target: id, detail });

const allUp = () => [
  service('api', 'ok'),
  service('database', 'ok'),
  service('redis', 'unused'),
  service('bucket', 'ok'),
  service('ai', 'ok'),
  service('compiler', 'down', 'Not watched.'),
];

interface World {
  papers: number;
  recordings: number;
  gaveUp: number;
  stripe: { type: string; outcome: 'handled' | 'failed' } | null;
  mail: Record<string, number>;
  broken: boolean;
}

function setup(world: Partial<World> = {}) {
  const state: World = {
    papers: 0,
    recordings: 0,
    gaveUp: 0,
    stripe: null,
    mail: {},
    broken: false,
    ...world,
  };
  // Answers a turn later, as a query would, or fails when the database is down.
  const query = async <T>(answer: () => T): Promise<T> => {
    await Promise.resolve();
    if (state.broken) throw new Error('database down');
    return answer();
  };
  const prisma = {
    pDF: { count: () => query(() => state.papers) },
    recording: { count: () => query(() => state.recordings) },
    storageDeletion: { count: () => query(() => state.gaveUp) },
    emailEvent: {
      groupBy: () =>
        query(() =>
          Object.entries(state.mail).map(([type, count]) => ({
            type,
            _count: { _all: count },
          })),
        ),
    },
    platformSetting: {
      findUnique: () =>
        query(() => (state.stripe ? { value: state.stripe } : null)),
    },
  } as unknown as PrismaService;
  const settings: Record<string, string> = {};
  const config = {
    get: (name: string) => settings[name],
  } as unknown as ConfigService;
  const calls: string[] = [];
  const alerts = {
    destination: () => 'slack',
    claimSweep: jest.fn(() => Promise.resolve(true)),
    raise: jest.fn((kind: string) => {
      calls.push(`raise ${kind}`);
      return Promise.resolve('sent');
    }),
    clear: jest.fn((kind: string) => {
      calls.push(`clear ${kind}`);
      return Promise.resolve('held');
    }),
  };
  const checks = new AlertChecksService(
    prisma,
    config,
    alerts as unknown as AlertsService,
  );
  checks.confirmMs = 0;
  checks.services = () => Promise.resolve(allUp());
  checks.mailProvider = () => Promise.resolve(null);
  return { checks, state, settings, alerts, calls };
}

const firing = (findings: Finding[]) =>
  findings.filter((finding) => finding.firing).map((finding) => finding.kind);

describe('the checks behind the alerts', () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = saved;
  });

  it('finds nothing wrong when everything answers, and clears every kind it can judge', async () => {
    const { checks, calls } = setup({
      stripe: { type: 'invoice.paid', outcome: 'handled' },
    });
    const findings = await checks.sweep();
    expect(firing(findings)).toEqual([]);
    expect(findings.map((finding) => finding.kind).sort()).toEqual(
      [
        'dependency.database',
        'dependency.redis',
        'dependency.bucket',
        'dependency.ai',
        'papers.failing',
        'recordings.failing',
        'storage.gave_up',
        'stripe.webhook',
        'mail.bounces',
        'mail.complaints',
      ].sort(),
    );
    expect(calls.every((call) => call.startsWith('clear '))).toBe(true);
  });

  it('calls a service down only when it fails twice in a row', async () => {
    const { checks } = setup();
    let round = 0;
    checks.services = () => {
      round += 1;
      return Promise.resolve(
        allUp().map((row) =>
          row.id === 'bucket' || (row.id === 'ai' && round === 1)
            ? service(row.id, 'down', 'The connection timed out.')
            : row,
        ),
      );
    };
    const findings = await checks.findings();
    expect(round).toBe(2);
    expect(firing(findings)).toEqual(['dependency.bucket']);
    expect(
      findings.find((finding) => finding.kind === 'dependency.bucket')?.detail,
    ).toBe('is not answering: The connection timed out.');
  });

  it('asks the mail provider and says when it does not answer', async () => {
    const { checks } = setup();
    checks.mailProvider = () =>
      Promise.resolve({ ok: false, detail: 'Resend could not be reached.' });
    expect(firing(await checks.findings())).toEqual(['dependency.mail']);
  });

  it('raises a burst of failed reads, given-up deletions, a failing Stripe event, and high mail rates', async () => {
    const { checks, calls } = setup({
      papers: 5,
      recordings: 3,
      gaveUp: 2,
      stripe: { type: 'customer.subscription.updated', outcome: 'failed' },
      mail: { sent: 200, bounced: 10, complained: 1 },
    });
    const findings = await checks.sweep();
    expect(firing(findings).sort()).toEqual(
      [
        'mail.bounces',
        'mail.complaints',
        'papers.failing',
        'recordings.failing',
        'storage.gave_up',
        'stripe.webhook',
      ].sort(),
    );
    const said = Object.fromEntries(
      findings.map((finding) => [finding.kind, finding.detail]),
    );
    expect(said['papers.failing']).toBe(
      'are failing: 5 papers could not be read in the last 30 minutes.',
    );
    expect(said['storage.gave_up']).toMatch(
      /^were given up: 2 stored objects could not be removed/,
    );
    expect(said['stripe.webhook']).toContain('customer.subscription.updated');
    expect(said['mail.bounces']).toBe(
      'are at 5.0% of the 200 messages sent in the last day (the limit is 4.0%).',
    );
    expect(calls).toContain('raise stripe.webhook');
  });

  it('stays quiet below the thresholds, and judges no mail rate until enough was sent', async () => {
    const { checks } = setup({
      papers: 4,
      recordings: 2,
      mail: { sent: 10, bounced: 5, complained: 2 },
    });
    expect(firing(await checks.findings())).toEqual([]);
  });

  it('changes nothing it cannot judge: a check whose data does not answer finds nothing', async () => {
    const { checks } = setup({ broken: true });
    const kinds = (await checks.findings()).map((finding) => finding.kind);
    expect(kinds).not.toContain('papers.failing');
    expect(kinds).not.toContain('storage.gave_up');
    expect(kinds).not.toContain('mail.bounces');
    expect(kinds).not.toContain('stripe.webhook');
  });

  it('in production, names the required settings that are missing, never their values', async () => {
    process.env.NODE_ENV = 'production';
    const { checks, settings } = setup();
    settings.JWT_SECRET = 'a-secret-value';
    const finding = (await checks.findings()).find(
      (item) => item.kind === 'config.missing',
    );
    expect(finding?.firing).toBe(true);
    expect(finding?.detail).toContain('DATABASE_URL');
    expect(finding?.detail).not.toContain('JWT_SECRET');
    expect(finding?.detail).not.toContain('a-secret-value');
  });

  it('runs only on the copy that takes the turn, and starts no timer in tests', async () => {
    const { checks, alerts } = setup();
    alerts.claimSweep.mockResolvedValueOnce(false);
    expect(await checks.kick()).toEqual([]);
    expect(alerts.raise).not.toHaveBeenCalled();
    expect(alerts.clear).not.toHaveBeenCalled();
    const timers = jest.spyOn(global, 'setInterval');
    process.env.NODE_ENV = 'test';
    checks.onModuleInit();
    checks.onApplicationBootstrap();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
  });
});
