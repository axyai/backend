import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import {
  AccessPolicyService,
  DEFAULT_ALLOWED_DOMAINS,
  cleanDomains,
} from './access-policy.service';

function setup(row: unknown = null, adminEmail = 'admin@axya.org') {
  const findUnique = jest.fn().mockResolvedValue(row);
  const upsert = jest
    .fn()
    .mockImplementation(({ create }: { create: { value: unknown } }) => {
      findUnique.mockResolvedValue({
        key: 'sign_up_access',
        value: create.value,
        updated_at: new Date(),
        updated_by: 'admin-id',
      });
      return Promise.resolve({});
    });
  const prisma = {
    platformSetting: { findUnique, upsert },
  } as unknown as PrismaService;
  const config = {
    get: (name: string) => (name === 'ADMIN_EMAIL' ? adminEmail : undefined),
  } as unknown as ConfigService;
  const service = new AccessPolicyService(prisma, config);
  let now = 1_000_000;
  service.now = () => now;
  return { service, findUnique, upsert, advance: (ms: number) => (now += ms) };
}

describe('who may sign up and sign in', () => {
  it('falls back to the launch list while nothing is stored', async () => {
    const { service } = setup();
    expect(await service.policy()).toMatchObject({
      mode: 'restricted',
      domains: DEFAULT_ALLOWED_DOMAINS,
      stored: false,
    });
    await expect(
      service.assertAllowed('noether@axya.org'),
    ).resolves.toBeUndefined();
    await expect(service.assertAllowed('noether@example.org')).rejects.toThrow(
      'Access is currently restricted to @axya.org, @axeom.org email addresses.',
    );
  });

  it('follows a stored list, and lets anyone in when open', async () => {
    const restricted = setup({
      value: { mode: 'restricted', domains: ['ias.edu'] },
      updated_at: new Date(),
      updated_by: 'a',
    });
    await expect(
      restricted.service.assertAllowed('noether@ias.edu'),
    ).resolves.toBeUndefined();
    await expect(
      restricted.service.assertAllowed('noether@axya.org'),
    ).rejects.toThrow('@ias.edu');
    const open = setup({
      value: { mode: 'open', domains: [] },
      updated_at: new Date(),
      updated_by: 'a',
    });
    await expect(
      open.service.assertAllowed('anyone@example.org'),
    ).resolves.toBeUndefined();
  });

  it("always lets the administrator's own address in, so the panel cannot be locked out", async () => {
    const { service } = setup(
      { value: { mode: 'restricted', domains: ['ias.edu'] } },
      'Root@Example.org',
    );
    await expect(
      service.assertAllowed('root@example.org'),
    ).resolves.toBeUndefined();
  });

  it('reads the setting at most once in ten seconds, and at once after a change', async () => {
    const { service, findUnique, advance } = setup();
    await service.policy();
    await service.policy();
    expect(findUnique).toHaveBeenCalledTimes(1);
    advance(10_001);
    await service.policy();
    expect(findUnique).toHaveBeenCalledTimes(2);
    await service.set('open', [], 'admin-id');
    await expect(
      service.assertAllowed('anyone@example.org'),
    ).resolves.toBeUndefined();
  });

  it('cleans and checks a list, and refuses an empty list unless open', async () => {
    expect(cleanDomains([' @IAS.edu ', 'ias.edu', 'axya.org'])).toEqual([
      'ias.edu',
      'axya.org',
    ]);
    expect(() => cleanDomains(['not a domain'])).toThrow(
      '"not a domain" is not a domain',
    );
    expect(() => cleanDomains(['localhost'])).toThrow('is not a domain');
    expect(() => cleanDomains('axya.org')).toThrow(
      'Send the domains as a list.',
    );
    const { service, upsert } = setup();
    await expect(service.set('restricted', [], 'admin-id')).rejects.toThrow(
      'Add at least one domain',
    );
    await expect(
      service.set('everyone' as 'open', [], 'admin-id'),
    ).rejects.toThrow('Choose either');
    expect(upsert).not.toHaveBeenCalled();
  });
});
