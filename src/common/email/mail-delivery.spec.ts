import {
  decideMailDelivery,
  escapeHtml,
  isUndeliverableAddress,
} from './mail-delivery';

const real = 'euler@axya.org';

describe('decideMailDelivery', () => {
  it('sends in development when a key is set, as production does', () => {
    expect(
      decideMailDelivery({ nodeEnv: 'development', hasApiKey: true }, real),
    ).toBe('send');
  });

  it('never sends in tests, even with a key set', () => {
    expect(decideMailDelivery({ nodeEnv: 'test', hasApiKey: true }, real)).toBe(
      'log',
    );
  });

  it('logs when NODE_ENV is not set at all', () => {
    expect(
      decideMailDelivery({ nodeEnv: undefined, hasApiKey: true }, real),
    ).toBe('log');
  });

  it('logs under test', () => {
    expect(decideMailDelivery({ nodeEnv: 'test', hasApiKey: true }, real)).toBe(
      'log',
    );
  });

  it('logs in development when there is no key', () => {
    expect(
      decideMailDelivery({ nodeEnv: 'development', hasApiKey: false }, real),
    ).toBe('log');
  });

  it('never mails a reserved address', () => {
    expect(
      decideMailDelivery(
        { nodeEnv: 'development', hasApiKey: true },
        'gauss@example.com',
      ),
    ).toBe('log');
    expect(
      decideMailDelivery(
        { nodeEnv: 'production', hasApiKey: true },
        'gauss@example.com',
      ),
    ).toBe('drop');
  });

  it('sends in production with a key, and drops without one', () => {
    expect(
      decideMailDelivery({ nodeEnv: 'production', hasApiKey: true }, real),
    ).toBe('send');
    expect(
      decideMailDelivery({ nodeEnv: 'production', hasApiKey: false }, real),
    ).toBe('drop');
  });
});

describe('isUndeliverableAddress', () => {
  it('treats reserved and malformed addresses as undeliverable', () => {
    for (const address of [
      'a@example.com',
      'a@mail.example.org',
      'a@example.net',
      'a@thing.test',
      'a@localhost',
      'a@x.invalid',
      'no-at-sign',
      '@axya.org',
      'a@',
    ]) {
      expect(isUndeliverableAddress(address)).toBe(true);
    }
  });

  it('accepts ordinary addresses, including ones that only contain a reserved word', () => {
    for (const address of [
      'a@axya.org',
      'a@notexample.com',
      'a@contest.io',
      'A@AXYA.ORG',
    ]) {
      expect(isUndeliverableAddress(address)).toBe(false);
    }
  });
});

describe('escapeHtml', () => {
  it('escapes markup a person could type into a name or a note', () => {
    expect(escapeHtml(`<a href="x">Tom & 'Co'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Co&#39;&lt;/a&gt;',
    );
  });
});
