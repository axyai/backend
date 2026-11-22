import {
  BadRequestException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  cleanKey,
  keyTail,
  openSecret,
  redactSecrets,
  sealSecret,
  sealingKey,
} from './ai-secrets';
import {
  blockedAddress,
  checkBaseUrl,
  checkResolved,
  guardedFetch,
  type LookupAll,
} from './url-guard';
import {
  decideAccess,
  planIncludesAssistant,
  type AccessInput,
} from './ai-access';
import { normalizeModels, rankModels } from './ai-providers';
import { UserRateLimit } from './ai-limits';
import { AiKeysService } from './ai-keys.service';
import { isPublicAddress } from '../common/access/public-https-fetch';
import { aiStore, ids, world } from '../common/access/fake-prisma.testing-spec';
import {
  BAD_KEY,
  GOOD_KEY,
  PROVIDER_SECRET_WORDS,
  startFakeProvider,
  type FakeProvider,
} from './fake-provider.testing-spec';

describe('sealing keys at rest', () => {
  const secret = 'a'.repeat(40);
  const key = sealingKey(secret)!;

  it('refuses a missing or short secret', () => {
    expect(sealingKey(undefined)).toBeNull();
    expect(sealingKey('short')).toBeNull();
    expect(sealingKey('x'.repeat(31))).toBeNull();
    expect(sealingKey('x'.repeat(32))).not.toBeNull();
  });

  it('seals and opens a key, with a fresh nonce each time', () => {
    const a = sealSecret('sk-test-1234567890', key);
    const b = sealSecret('sk-test-1234567890', key);
    expect(a).not.toEqual(b);
    expect(a.split('.')[1]).not.toEqual(b.split('.')[1]);
    expect(a).not.toContain('sk-test');
    expect(openSecret(a, key)).toBe('sk-test-1234567890');
  });

  it('will not open a key whose tag or body was changed', () => {
    const sealed = sealSecret('sk-test-1234567890', key);
    const [version, iv, tag, body] = sealed.split('.');
    const badTag = Buffer.from(tag, 'base64');
    badTag[0] ^= 1;
    expect(
      openSecret([version, iv, badTag.toString('base64'), body].join('.'), key),
    ).toBeNull();
    const badBody = Buffer.from(body, 'base64');
    badBody[0] ^= 1;
    expect(
      openSecret([version, iv, tag, badBody.toString('base64')].join('.'), key),
    ).toBeNull();
    expect(openSecret('garbage', key)).toBeNull();
  });

  it('will not open a key sealed under another secret', () => {
    const sealed = sealSecret('sk-test-1234567890', key);
    expect(openSecret(sealed, sealingKey('b'.repeat(40))!)).toBeNull();
  });

  it('cleans what was typed and keeps only the tail', () => {
    expect(cleanKey('  sk-abc  ')).toEqual({ ok: true, key: 'sk-abc' });
    expect(cleanKey('sk-a\nbc').ok).toBe(false);
    expect(cleanKey('sk a').ok).toBe(false);
    expect(cleanKey('').ok).toBe(false);
    expect(cleanKey('x'.repeat(512)).ok).toBe(true);
    expect(cleanKey('x'.repeat(513)).ok).toBe(false);
    expect(keyTail('sk-abcdef1234')).toBe('1234');
  });

  it('removes keys from messages before they are logged', () => {
    const text = redactSecrets(
      'Invalid API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123 (key=AIzaSyA1234567890abcdefghijkl)',
      'sk-proj-abcdefghijklmnopqrstuvwxyz0123',
    );
    expect(text).not.toContain('abcdefghijklmnop');
    expect(text).not.toContain('AIzaSy');
  });
});

describe('base URLs for the OpenAI-compatible provider', () => {
  it('needs https, except for localhost while developing', () => {
    expect(checkBaseUrl('https://api.example.com/v1/', true)).toEqual({
      ok: true,
      url: 'https://api.example.com/v1',
      local: false,
    });
    expect(checkBaseUrl('http://api.example.com/v1', false).ok).toBe(false);
    for (const local of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:1234/v1',
      'http://[::1]:8080/v1',
    ]) {
      expect(checkBaseUrl(local, false)).toMatchObject({
        ok: true,
        local: true,
      });
      expect(checkBaseUrl(local, true).ok).toBe(false);
    }
    expect(checkBaseUrl('https://localhost/v1', true).ok).toBe(false);
    expect(checkBaseUrl('http://api.example.com/v1', true)).toEqual({
      ok: false,
      reason: 'The base URL must start with https://.',
    });
  });

  it('refuses credentials, queries, junk, and private hosts written as addresses or names', () => {
    expect(checkBaseUrl('https://user:pass@example.com/v1', false).ok).toBe(
      false,
    );
    expect(checkBaseUrl('https://example.com/v1?x=1', false).ok).toBe(false);
    expect(checkBaseUrl('not a url', false).ok).toBe(false);
    expect(checkBaseUrl('ftp://example.com', false).ok).toBe(false);
    for (const url of [
      'https://169.254.169.254/latest',
      'https://10.1.2.3/v1',
      'https://[fd00::1]/v1',
      'https://[::ffff:10.0.0.1]/v1',
      'https://metadata.google.internal/v1',
      'https://intranet/v1',
      'https://printer.local/v1',
    ])
      expect([url, checkBaseUrl(url, false).ok]).toEqual([url, false]);
  });

  it('refuses each private, reserved, or metadata address family', () => {
    for (const a of [
      '10.0.0.1', // private
      '172.16.5.4',
      '192.168.1.1',
      '127.0.0.1', // loopback
      '::1',
      '169.254.169.254', // link-local, the metadata service
      'fe80::1',
      '100.64.0.1', // carrier-grade NAT
      'fd12:3456::1', // unique local
      '64:ff9b::a9fe:a9fe', // NAT64
      '2002:0a00:0001::1', // 6to4
      '::ffff:10.0.0.1', // IPv4 inside IPv6
      '::ffff:169.254.169.254',
      '::10.0.0.1', // IPv4-compatible
      '0.0.0.0',
      '::',
      '224.0.0.1',
      'not-an-address',
    ]) {
      expect([a, blockedAddress(a)]).toEqual([a, true]);
    }
    for (const a of [
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '2606:4700:4700::1111',
    ]) {
      expect([a, blockedAddress(a)]).toEqual([a, false]);
    }
  });

  it('shares the address rule with the paper downloads', () => {
    for (const a of ['10.0.0.1', '8.8.8.8', '2002::1', 'fe80::1', '::1'])
      expect(blockedAddress(a)).toBe(!isPublicAddress(a));
  });

  const lookupOf =
    (...answers: string[][]): LookupAll =>
    (_host, _options, callback) => {
      const addresses = answers.length > 1 ? answers.shift()! : answers[0];
      callback(
        null,
        addresses.map((address) => ({
          address,
          family: address.includes(':') ? 6 : 4,
        })),
      );
    };

  it('checks every address a name resolves to', async () => {
    expect(
      (await checkResolved('example.com', false, lookupOf(['93.184.216.34'])))
        .ok,
    ).toBe(true);
    expect(
      (
        await checkResolved(
          'rebind.example',
          false,
          lookupOf(['93.184.216.34', '10.0.0.1']),
        )
      ).ok,
    ).toBe(false);
    expect(
      (await checkResolved('sneaky.example', false, lookupOf(['127.0.0.1'])))
        .ok,
    ).toBe(false);
    expect(
      (await checkResolved('localhost', true, lookupOf(['127.0.0.1']))).ok,
    ).toBe(true);
  });

  it('refuses a name that answers public when checked and private on connect (DNS rebinding)', async () => {
    const lookup = lookupOf(['93.184.216.34'], ['169.254.169.254']);
    expect((await checkResolved('rebind.example', false, lookup)).ok).toBe(
      true,
    );
    await expect(
      guardedFetch(false, lookup)('https://rebind.example/v1/models'),
    ).rejects.toMatchObject({ code: 'EADDRBLOCKED' });
  });
});

describe('who pays for an assistant request', () => {
  const base: AccessInput = {
    keys: new Set(),
    platformEnabled: false,
    platformConfigured: true,
    planIncludesAssistant: true,
    production: true,
  };

  it('with Platform AI off, only an own key works, on every plan', () => {
    expect(decideAccess(base)).toEqual({
      ok: false,
      reason: 'no_key',
      upgrade: false,
    });
    expect(decideAccess({ ...base, keys: new Set(['openai']) })).toEqual({
      ok: true,
      source: 'own',
      provider: 'openai',
    });
    expect(
      decideAccess({
        ...base,
        planIncludesAssistant: false,
        keys: new Set(['anthropic']),
      }),
    ).toEqual({ ok: true, source: 'own', provider: 'anthropic' });
    expect(decideAccess({ ...base, requested: 'platform' })).toMatchObject({
      ok: false,
    });
  });

  it('with Platform AI on, a plan that includes the assistant may use the platform', () => {
    const on = { ...base, platformEnabled: true };
    expect(decideAccess(on)).toEqual({
      ok: true,
      source: 'platform',
      provider: 'platform',
    });
    expect(decideAccess({ ...on, planIncludesAssistant: false })).toEqual({
      ok: false,
      reason: 'no_key',
      upgrade: true,
    });
    expect(decideAccess({ ...on, platformConfigured: false })).toEqual({
      ok: false,
      reason: 'no_key',
      upgrade: false,
    });
  });

  it('an own key is used before the platform, and the chosen provider before others', () => {
    const on = {
      ...base,
      platformEnabled: true,
      keys: new Set(['openai', 'groq'] as const),
    };
    expect(decideAccess(on)).toEqual({
      ok: true,
      source: 'own',
      provider: 'openai',
    });
    expect(decideAccess({ ...on, preferred: 'groq' })).toEqual({
      ok: true,
      source: 'own',
      provider: 'groq',
    });
    expect(
      decideAccess({ ...on, requested: 'groq', preferred: 'openai' }),
    ).toEqual({ ok: true, source: 'own', provider: 'groq' });
    expect(decideAccess({ ...on, requested: 'platform' })).toEqual({
      ok: true,
      source: 'platform',
      provider: 'platform',
    });
    expect(decideAccess({ ...on, requested: 'mistral' })).toEqual({
      ok: true,
      source: 'own',
      provider: 'openai',
    });
    expect(
      decideAccess({ ...base, platformEnabled: true, preferred: 'platform' }),
    ).toEqual({ ok: true, source: 'platform', provider: 'platform' });
  });

  it('the local test model exists only outside production, and only when chosen', () => {
    expect(decideAccess({ ...base, requested: 'local' })).toMatchObject({
      ok: false,
    });
    expect(
      decideAccess({ ...base, production: false, requested: 'local' }),
    ).toEqual({ ok: true, source: 'local', provider: 'local' });
    expect(decideAccess({ ...base, production: false })).toMatchObject({
      ok: false,
    });
    expect(
      decideAccess({ ...base, production: false, preferred: 'local' }),
    ).toEqual({ ok: true, source: 'local', provider: 'local' });
    expect(
      decideAccess({ ...base, production: true, preferred: 'local' }),
    ).toMatchObject({ ok: false });
    expect(
      decideAccess({
        ...base,
        production: false,
        preferred: 'local',
        keys: new Set(['openai']),
      }),
    ).toEqual({ ok: true, source: 'own', provider: 'openai' });
  });

  it('includes the assistant on every plan with monthly messages, Free (10) included, and a lapsed paid plan counts as Free', () => {
    expect(planIncludesAssistant('pro', 'active')).toBe(true);
    expect(planIncludesAssistant('enterprise', 'trialing')).toBe(true);
    expect(planIncludesAssistant('PRO', 'Active')).toBe(true);
    expect(planIncludesAssistant('free', 'active')).toBe(true);
    expect(planIncludesAssistant('free', 'cancelled')).toBe(true);
    expect(planIncludesAssistant(null, null)).toBe(true);
    expect(planIncludesAssistant('pro', 'paused')).toBe(true);
    expect(planIncludesAssistant('gold', 'active')).toBe(true);
  });
});

describe('model lists', () => {
  it('reads each provider shape and puts the suggested models first', () => {
    const openrouter = normalizeModels('openrouter', {
      data: [
        {
          id: 'x/no-tools',
          name: 'No tools',
          context_length: 8000,
          supported_parameters: ['temperature'],
        },
        {
          id: 'anthropic/claude-haiku-5.5',
          name: 'Haiku',
          context_length: 1000000,
          supported_parameters: ['tools'],
        },
      ],
    });
    expect(openrouter.find((m) => m.id === 'x/no-tools')?.tools).toBe(false);
    expect(rankModels('openrouter', openrouter)[0]).toMatchObject({
      id: 'anthropic/claude-haiku-5.5',
      suggested: 'fast',
      contextTokens: 1000000,
      tools: true,
    });
    const anthropic = rankModels(
      'anthropic',
      normalizeModels('anthropic', {
        data: [
          { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' },
          { id: 'claude-sonnet-5-5' },
          { id: 'claude-opus-5-5', max_input_tokens: 400000 },
        ],
      }),
    );
    expect(anthropic.map((m) => [m.id, m.name, m.suggested])).toEqual([
      ['claude-opus-5-5', 'Claude Opus 5.5', 'flagship'],
      ['claude-haiku-5-5', 'Claude Haiku 5.5', 'fast'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5', undefined],
    ]);
    expect(anthropic[0].contextTokens).toBe(400000);
  });
});

describe('per-person limits', () => {
  it('allows the limit in a window, then says how long to wait', () => {
    const limit = new UserRateLimit(2, 60_000);
    expect(limit.take('a', 0)).toEqual({ ok: true });
    expect(limit.take('a', 1_000)).toEqual({ ok: true });
    expect(limit.take('a', 2_000)).toEqual({ ok: false, retryAfter: 58 });
    expect(limit.take('b', 2_000)).toEqual({ ok: true });
    expect(limit.take('a', 60_001)).toEqual({ ok: true });
  });
});

describe('people’s own keys, against a fake provider', () => {
  let fake: FakeProvider;
  beforeAll(async () => {
    fake = await startFakeProvider();
  });
  afterAll(async () => {
    await fake.close();
  });

  function setup(env: Record<string, string> = {}) {
    const w = world();
    const store = aiStore(w);
    const values: Record<string, string> = {
      NODE_ENV: 'test',
      AI_KEY_SECRET: 'z'.repeat(40),
      ...env,
    };
    const config = {
      get: (name: string) => values[name],
    } as unknown as ConfigService;
    const keys = new AiKeysService(w.prisma, config);
    keys.keyChecks = new UserRateLimit(1_000, 60_000);
    return { store, keys };
  }

  it('checks a good key with one model list call, seals it, and never shows it again', async () => {
    const { store, keys } = setup();
    const before = fake.modelListCalls;
    const saved = await keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
    expect(fake.modelListCalls).toBe(before + 1);
    expect(saved).toMatchObject({
      provider: 'compatible',
      last4: GOOD_KEY.slice(-4),
      base_url: fake.url,
      models: 2,
    });
    expect(JSON.stringify(saved)).not.toContain(GOOD_KEY);
    expect(store.keys).toHaveLength(1);
    expect(String(store.keys[0].sealed_key)).not.toContain(GOOD_KEY);
    const listed = await keys.list(ids.owner);
    expect(listed).toEqual([
      {
        provider: 'compatible',
        name: 'OpenAI-compatible',
        last4: GOOD_KEY.slice(-4),
        base_url: fake.url,
        created_at: store.keys[0].created_at,
        last_used_at: null,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain(GOOD_KEY);
    const models = await keys.modelsFor(ids.owner, 'compatible');
    expect(models.map((m) => m.id)).toEqual(['fake-large', 'fake-small']);
    expect(models[0].contextTokens).toBe(fake.contextLength);
  });

  it('refuses a key the provider refuses, without the key or the provider’s words in the message', async () => {
    const { store, keys } = setup();
    const error = (await keys
      .save(ids.owner, 'compatible', BAD_KEY, fake.url)
      .catch((e: unknown) => e)) as HttpException;
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toBe(
      'OpenAI-compatible did not accept this key. Check that it is copied whole and still active.',
    );
    const everything = JSON.stringify(error.getResponse()) + error.message;
    expect(everything).not.toContain(BAD_KEY);
    expect(everything).not.toContain(PROVIDER_SECRET_WORDS);
    expect(store.keys).toHaveLength(0);
  });

  it('checks the key’s shape and prefix before calling anyone', async () => {
    const { keys } = setup();
    const before = fake.modelListCalls;
    await expect(
      keys.save(ids.owner, 'openai', 'not-an-openai-key', null),
    ).rejects.toThrow(
      'OpenAI keys start with "sk-". Check that this key is for OpenAI.',
    );
    await expect(
      keys.save(ids.owner, 'compatible', 'two\nlines', fake.url),
    ).rejects.toThrow(
      'The key has spaces or line breaks in it. Copy it again from the provider.',
    );
    await expect(
      keys.save(ids.owner, 'compatible', 'x'.repeat(513), fake.url),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      keys.save(ids.owner, 'nobody', GOOD_KEY, fake.url),
    ).rejects.toThrow('Choose a provider.');
    expect(fake.modelListCalls).toBe(before);
  });

  it('refuses plain http in production before calling anyone', async () => {
    const { keys } = setup({ NODE_ENV: 'production' });
    const before = fake.modelListCalls;
    await expect(
      keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fake.modelListCalls).toBe(before);
  });

  it('allows ten key checks in ten minutes', async () => {
    const { keys } = setup();
    keys.keyChecks = new UserRateLimit(10, 600_000);
    for (let i = 0; i < 10; i++)
      await keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
    const error = (await keys
      .save(ids.owner, 'compatible', GOOD_KEY, fake.url)
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(429);
  });

  it('deletes a key at once and clears a default that pointed at it', async () => {
    const { store, keys } = setup();
    await keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
    store.preferences.push({
      id: 'p1',
      user_id: ids.owner,
      provider: 'compatible',
      model: 'fake-large',
    });
    await keys.remove(ids.owner, 'compatible');
    expect(store.keys).toHaveLength(0);
    expect(store.preferences[0]).toMatchObject({
      provider: null,
      model: null,
    });
    expect(await keys.credentials(ids.owner, 'compatible')).toBeNull();
    await expect(keys.remove(ids.owner, 'compatible')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('stores nothing without AI_KEY_SECRET, and says so', async () => {
    const { store, keys } = setup({ AI_KEY_SECRET: 'too-short' });
    expect(keys.canStore).toBe(false);
    expect(() => keys.assertCanStore()).toThrow(ServiceUnavailableException);
    await expect(
      keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url),
    ).rejects.toThrow(
      'This server cannot store API keys yet: an administrator must set AI_KEY_SECRET (32 characters or more).',
    );
    expect(store.keys).toHaveLength(0);
  });

  it('cannot open a key after the secret changes', async () => {
    const first = setup();
    await first.keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
    const values: Record<string, string> = {
      NODE_ENV: 'test',
      AI_KEY_SECRET: 'y'.repeat(40),
    };
    const other = new AiKeysService(
      (first.keys as unknown as { prisma: never }).prisma,
      { get: (name: string) => values[name] } as unknown as ConfigService,
    );
    jest
      .spyOn(
        (other as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    expect(await other.credentials(ids.owner, 'compatible')).toBeNull();
  });
});
