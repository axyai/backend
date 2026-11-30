import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { PLAN_TABLE } from '../common/plan-limits';
import { ConnectionsService, type Signed } from './connections.service';
import { MemoryConnectionsStore } from './memory-store.testing-spec';
import { offeredProviders, PROVIDERS } from './connection-providers';
import { openToken, ProviderError, stateId, tokenKey } from './oauth';
import {
  hmacSha1,
  normalizedParameters,
  oauth1Header,
  percent,
  signatureBase,
} from './providers/oauth1';
import { onedriveAdapter, ONEDRIVE_SCOPES } from './providers/onedrive';
import {
  zoteroAdapter,
  zoteroLibrary,
  type ZoteroChanges,
  type ZoteroCollection,
  type ZoteroItem,
  type ZoteroItemData,
} from './providers/zotero';
import type { Http, HttpRequest } from './providers/provider';
import {
  citationOf,
  dateOf,
  isStoredPdf,
  parentsFirst,
  tagsOf,
} from './zotero/zotero-map';
import { ZoteroSyncService } from './zotero/zotero-sync.service';
import type {
  KnownItem,
  NewRecord,
  PaperData,
  RecordKind,
  SyncPatch,
  ZoteroRecordRow,
  ZoteroStore,
} from './zotero/zotero.store';

/* OneDrive and Zotero: the OAuth 1.0a signature, both adapters against a fake network, both round trips through the service, Zotero's items as the library reads them, and syncs into an in-memory library. Nothing here reaches Microsoft or Zotero. */

const KEY = 'k'.repeat(40);
const ENV = {
  NODE_ENV: 'test',
  CONNECTIONS_TOKEN_KEY: KEY,
  FRONTEND_URL: 'https://axya.org',
  MICROSOFT_CLIENT_ID: 'ms-client',
  MICROSOFT_CLIENT_SECRET: 'ms-secret',
  ZOTERO_CLIENT_KEY: 'zotero-client',
  ZOTERO_CLIENT_SECRET: 'zotero-secret',
} as NodeJS.ProcessEnv;
const euler: Signed = {
  id: 'euler',
  email: 'euler@axya.org',
  session_id: 's1',
};
const gauss: Signed = {
  id: 'gauss',
  email: 'gauss@axya.org',
  session_id: 's9',
};

/** A fake network that keeps every request and answers by the first part of the address it contains; an answer may be a function of the request. */
function network(answers: Record<string, unknown>) {
  const calls: Array<{ url: string; request: HttpRequest }> = [];
  const http: Http = (url, request = {}) => {
    calls.push({ url, request });
    const hit = Object.keys(answers).find((part) => url.includes(part));
    if (!hit)
      return Promise.reject(new ProviderError('refused', 'refused', 404));
    const answer = answers[hit];
    if (answer instanceof ProviderError) return Promise.reject(answer);
    const made =
      typeof answer === 'function'
        ? (
            answer as (
              u: string,
              r: HttpRequest,
            ) => { body: unknown; headers?: Record<string, string> }
          )(url, request)
        : { body: answer };
    const body = made.body;
    return Promise.resolve({
      buffer: Buffer.isBuffer(body)
        ? body
        : typeof body === 'string'
          ? Buffer.from(body)
          : Buffer.from(JSON.stringify(body)),
      contentType: 'application/json',
      headers: made.headers,
    });
  };
  return { http, calls };
}

function service() {
  const store = new MemoryConnectionsStore();
  const events: Array<Record<string, unknown>> = [];
  const plans = {
    allowance: () => Promise.resolve(PLAN_TABLE.max),
    assertEntitled: () => Promise.resolve(),
    count: jest.fn().mockResolvedValue({ ok: true, used: 0 }),
  };
  const connections = new ConnectionsService(
    {} as never,
    plans as never,
    {
      record: (event: Record<string, unknown>) => {
        events.push(event);
        return Promise.resolve();
      },
    } as never,
  );
  connections.store = store;
  connections.env = ENV;
  return { store, events, plans, connections };
}

afterEach(() => jest.restoreAllMocks());

describe('OAuth 1.0a signatures', () => {
  it('encodes as RFC 5849 does, reserved characters and UTF-8 included', () => {
    expect(percent('Ladies + Gentlemen')).toBe('Ladies%20%2B%20Gentlemen');
    expect(percent("An encoded string!*'()")).toBe(
      'An%20encoded%20string%21%2A%27%28%29',
    );
    expect(percent('Dogs, Cats & Mice')).toBe('Dogs%2C%20Cats%20%26%20Mice');
    expect(percent('☃')).toBe('%E2%98%83');
    expect(percent('-._~')).toBe('-._~');
  });

  it('normalizes the parameters of RFC 5849 section 3.4.1.3.2 exactly', () => {
    expect(
      normalizedParameters([
        ['b5', '=%3D'],
        ['a3', 'a'],
        ['c@', ''],
        ['a2', 'r b'],
        ['oauth_consumer_key', '9djdj82h48djs9d2'],
        ['oauth_token', 'kkk9d7dh3k39sjv7'],
        ['oauth_signature_method', 'HMAC-SHA1'],
        ['oauth_timestamp', '137131201'],
        ['oauth_nonce', '7d8f3e4a'],
        ['c2', ''],
        ['a3', '2 q'],
      ]),
    ).toBe(
      'a2=r%20b&a3=2%20q&a3=a&b5=%3D%253D&c%40=&c2=&oauth_consumer_key=9djdj82h48djs9d2&oauth_nonce=7d8f3e4a&oauth_signature_method=HMAC-SHA1&oauth_timestamp=137131201&oauth_token=kkk9d7dh3k39sjv7',
    );
  });

  it('signs the OAuth Core 1.0 example to its published signature', () => {
    const base = signatureBase(
      'GET',
      'http://photos.example.net/photos?file=vacation.jpg&size=original',
      [
        ['oauth_consumer_key', 'dpf43f3p2l4k3l03'],
        ['oauth_token', 'nnch734d00sl2jdk'],
        ['oauth_signature_method', 'HMAC-SHA1'],
        ['oauth_timestamp', '1191242096'],
        ['oauth_nonce', 'kllo9940pd9333jh'],
        ['oauth_version', '1.0'],
      ],
    );
    expect(base).toBe(
      'GET&http%3A%2F%2Fphotos.example.net%2Fphotos&file%3Dvacation.jpg%26oauth_consumer_key%3Ddpf43f3p2l4k3l03%26oauth_nonce%3Dkllo9940pd9333jh%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D1191242096%26oauth_token%3Dnnch734d00sl2jdk%26oauth_version%3D1.0%26size%3Doriginal',
    );
    expect(hmacSha1(base, 'kd94hf93k423kf44', 'pfkkdhi9sl3r4s00')).toBe(
      'tR3+Ty81lMeYAr/Fid0kMTYa/WM=',
    );
    // The same through the header builder, which signs what it sends.
    const header = oauth1Header({
      method: 'GET',
      url: 'http://photos.example.net/photos?file=vacation.jpg&size=original',
      clientKey: 'dpf43f3p2l4k3l03',
      clientSecret: 'kd94hf93k423kf44',
      token: 'nnch734d00sl2jdk',
      tokenSecret: 'pfkkdhi9sl3r4s00',
      nonce: 'kllo9940pd9333jh',
      timestamp: 1191242096,
    });
    expect(header).toContain(
      'oauth_signature="tR3%2BTy81lMeYAr%2FFid0kMTYa%2FWM%3D"',
    );
    expect(
      header.startsWith('OAuth oauth_consumer_key="dpf43f3p2l4k3l03"'),
    ).toBe(true);
  });

  it('drops a default port and lower-cases the host, and keeps a path', () => {
    expect(
      signatureBase('post', 'HTTPS://WWW.Zotero.org:443/oauth/request', []),
    ).toBe('POST&https%3A%2F%2Fwww.zotero.org%2Foauth%2Frequest&');
  });
});

describe('the OneDrive adapter', () => {
  const credentials = { clientId: 'ms-client', clientSecret: 'ms-secret' };
  const round = {
    state: 'S'.repeat(43),
    challenge: 'C'.repeat(43),
    redirectUri: 'https://axya.org/connect/onedrive',
    pick: false,
  };

  it('asks the common endpoint for read-only scopes with PKCE, and trades the code with the verifier and the secret', async () => {
    const { http, calls } = network({
      '/oauth2/v2.0/token': {
        access_token: 'ms-access',
        refresh_token: 'ms-refresh',
        expires_in: 3599,
      },
      '/me?': {
        id: 'ms-user',
        mail: null,
        userPrincipalName: 'euler@outlook.com',
      },
    });
    const onedrive = onedriveAdapter(http, credentials);
    const url = new URL(onedrive.authorizeUrl(round));
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'ms-client',
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: 'https://axya.org/connect/onedrive',
      scope: 'offline_access User.Read Files.Read',
      state: round.state,
      code_challenge: round.challenge,
      code_challenge_method: 'S256',
    });
    expect(ONEDRIVE_SCOPES).not.toMatch(/Write|\.All/);
    const tokens = await onedrive.exchange({
      code: 'the-code',
      verifier: 'the-verifier',
      redirectUri: round.redirectUri,
    });
    expect(tokens).toEqual({
      accessToken: 'ms-access',
      refreshToken: 'ms-refresh',
      expiresIn: 3599,
      refreshExpiresIn: null,
    });
    const sent = new URLSearchParams(calls[0].request.body);
    expect(Object.fromEntries(sent)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'the-code',
      code_verifier: 'the-verifier',
      client_secret: 'ms-secret',
      redirect_uri: round.redirectUri,
    });
    await onedrive.refresh('ms-refresh');
    expect(new URLSearchParams(calls[1].request.body).get('grant_type')).toBe(
      'refresh_token',
    );
    expect(await onedrive.account('ms-access')).toEqual({
      id: 'ms-user',
      label: 'euler@outlook.com',
    });
    expect(calls[2].request.headers).toEqual({
      Authorization: 'Bearer ms-access',
    });
    // Microsoft has no grant to end: revoking asks nothing of the network.
    await onedrive.revoke({
      accessToken: 'ms-access',
      refreshToken: 'ms-refresh',
    });
    expect(calls).toHaveLength(3);
  });

  it('lists a folder for the picker, folders first, and leaves out shared items and notebooks', async () => {
    const { http } = network({
      '/me/drive/root/children': {
        value: [
          { id: 'A!2', name: 'thesis.pdf', size: 2048, file: {} },
          { id: 'A!1', name: 'Papers', folder: { childCount: 3 } },
          { id: 'B!9', name: 'Shared with me', folder: {}, remoteItem: {} },
          { id: 'A!3', name: 'Notebook', package: { type: 'oneNote' } },
        ],
      },
    });
    const entries = await onedriveAdapter(http, credentials).places(
      't',
      'folder',
      null,
    );
    expect(
      entries.map((entry) => [entry.kind, entry.name, entry.size]),
    ).toEqual([
      ['folder', 'Papers', null],
      ['file', 'thesis.pdf', 2048],
    ]);
    await expect(
      onedriveAdapter(http, credentials).places('t', 'folder', '../etc'),
    ).rejects.toMatchObject({ kind: 'refused' });
  });

  it('walks a linked folder with paths, follows the next page only on Graph, and reads a file through its content', async () => {
    const graph = 'https://graph.microsoft.com/v1.0';
    const { http, calls } = network({
      'items/F!1?$select=id,name,folder': {
        id: 'F!1',
        name: 'Basel',
        folder: {},
      },
      'items/F!1/children?$select': {
        value: [
          { id: 'F!2', name: 'main.tex', size: 10, file: {}, cTag: 'c1' },
          { id: 'F!3', name: 'sections', folder: {} },
        ],
        '@odata.nextLink': `${graph}/me/drive/items/F!1/children?$skiptoken=2`,
      },
      'items/F!1/children?$skiptoken=2': {
        value: [{ id: 'F!4', name: 'refs.bib', size: 5, file: {}, eTag: 'e4' }],
        '@odata.nextLink': 'https://elsewhere.example/steal',
      },
      'items/F!3/children': {
        value: [
          { id: 'F!5', name: 'proof.tex', size: 7, file: {}, cTag: 'c5' },
        ],
      },
      'items/F!2/content': Buffer.from('\\documentclass{article}'),
    });
    const onedrive = onedriveAdapter(http, credentials);
    const listing = await onedrive.list('t', {
      kind: 'folder',
      folder: 'F!1',
      name: 'Basel',
    });
    expect(listing.files.map((file) => [file.path, file.revision])).toEqual([
      ['main.tex', 'c1'],
      ['refs.bib', 'e4'],
      ['sections/proof.tex', 'c5'],
    ]);
    expect(calls.some((call) => call.url.includes('elsewhere.example'))).toBe(
      false,
    );
    const bytes = await onedrive.download(
      't',
      { kind: 'folder', folder: 'F!1', name: 'Basel' },
      listing.files[0],
      1_000,
    );
    expect(bytes.toString()).toBe('\\documentclass{article}');
    expect(calls.at(-1)?.request).toMatchObject({
      headers: { Authorization: 'Bearer t' },
      maxBytes: 1_000,
    });
  });

  it('reads chosen files by id and leaves out one that is gone', async () => {
    const { http } = network({
      'items/G!1?': {
        id: 'G!1',
        name: 'notes.md',
        size: 3,
        file: {},
        cTag: 'x',
      },
      'items/G!2?': new ProviderError('refused', 'gone', 404),
    });
    const listing = await onedriveAdapter(http, credentials).list('t', {
      kind: 'files',
      files: [
        { id: 'G!1', name: 'notes.md' },
        { id: 'G!2', name: 'old.md' },
        { id: 'bad/../id', name: 'x' },
      ],
    });
    expect(listing.files.map((file) => file.path)).toEqual(['notes.md']);
  });
});

describe('the Zotero adapter', () => {
  const credentials = {
    clientId: 'zotero-client',
    clientSecret: 'zotero-secret',
  };
  const sign = { nonce: () => 'nonce', now: () => 1_700_000_000_000 };

  it('asks for a request token with a signed callback, sends the browser with read-only permissions, and trades the verifier for the key', async () => {
    const { http, calls } = network({
      '/oauth/request':
        'oauth_token=reqtoken123&oauth_token_secret=reqsecret&oauth_callback_confirmed=true',
      '/oauth/access':
        'oauth_token=APIKEY123456789012345678&oauth_token_secret=APIKEY123456789012345678&userID=475425&username=euler',
    });
    const zotero = zoteroAdapter(http, credentials, sign);
    const begun = await zotero.begin!({
      redirectUri: 'https://axya.org/connect/zotero',
    });
    expect(begun.handle).toBe('reqtoken123');
    expect(begun.secret).toBe('reqsecret');
    const url = new URL(begun.authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      'https://www.zotero.org/oauth/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      oauth_token: 'reqtoken123',
      library_access: '1',
      notes_access: '0',
      write_access: '0',
      all_groups: 'none',
      name: 'Axya',
    });
    // The request step is signed with the client secret alone, and carries the callback.
    const first = calls[0].request.headers!.Authorization;
    expect(first).toContain(
      'oauth_callback="https%3A%2F%2Faxya.org%2Fconnect%2Fzotero"',
    );
    const expected = hmacSha1(
      signatureBase('POST', 'https://www.zotero.org/oauth/request', [
        ['oauth_consumer_key', 'zotero-client'],
        ['oauth_nonce', 'nonce'],
        ['oauth_signature_method', 'HMAC-SHA1'],
        ['oauth_timestamp', '1700000000'],
        ['oauth_version', '1.0'],
        ['oauth_callback', 'https://axya.org/connect/zotero'],
      ]),
      'zotero-secret',
      '',
    );
    expect(first).toContain(`oauth_signature="${percent(expected)}"`);
    const tokens = await zotero.exchange({
      code: 'verifier9',
      verifier: 'reqsecret',
      redirectUri: '',
      handle: 'reqtoken123',
    });
    expect(tokens).toEqual({
      accessToken: 'APIKEY123456789012345678',
      refreshToken: null,
      expiresIn: null,
      refreshExpiresIn: null,
    });
    // The access step is signed with the request token's secret too, and carries the token and the verifier.
    const second = calls[1].request.headers!.Authorization;
    expect(second).toContain('oauth_token="reqtoken123"');
    expect(second).toContain('oauth_verifier="verifier9"');
    const signed = hmacSha1(
      signatureBase('POST', 'https://www.zotero.org/oauth/access', [
        ['oauth_consumer_key', 'zotero-client'],
        ['oauth_nonce', 'nonce'],
        ['oauth_signature_method', 'HMAC-SHA1'],
        ['oauth_timestamp', '1700000000'],
        ['oauth_version', '1.0'],
        ['oauth_token', 'reqtoken123'],
        ['oauth_verifier', 'verifier9'],
      ]),
      'zotero-secret',
      'reqsecret',
    );
    expect(second).toContain(`oauth_signature="${percent(signed)}"`);
  });

  it('refuses an answer without a key, and has nothing to refresh', async () => {
    const { http } = network({
      '/oauth/access': 'oauth_problem=verifier_invalid',
    });
    const zotero = zoteroAdapter(http, credentials, sign);
    await expect(
      zotero.exchange({
        code: 'v',
        verifier: 's',
        redirectUri: '',
        handle: 'reqtoken123',
      }),
    ).rejects.toMatchObject({ kind: 'refused' });
    await expect(zotero.refresh('x')).rejects.toMatchObject({
      kind: 'refused',
    });
  });

  it('says who the key belongs to, refuses a key that cannot read the library, and deletes the key on revoke', async () => {
    const { http, calls } = network({
      '/keys/GOODKEY': {
        userID: 475425,
        username: 'euler',
        access: { user: { library: true } },
      },
      '/keys/BLINDKEY': {
        userID: 475425,
        username: 'euler',
        access: { user: { library: false } },
      },
    });
    const zotero = zoteroAdapter(http, credentials);
    expect(await zotero.account('GOODKEY')).toEqual({
      id: '475425',
      label: 'euler',
    });
    expect(calls[0].request.headers).toEqual({
      Authorization: 'Bearer GOODKEY',
      'Zotero-API-Version': '3',
    });
    await expect(zotero.account('BLINDKEY')).rejects.toMatchObject({
      kind: 'refused',
    });
    await zotero.revoke({ accessToken: 'GOODKEY', refreshToken: null });
    expect(calls.at(-1)).toMatchObject({
      url: 'https://api.zotero.org/keys/GOODKEY',
      request: { method: 'DELETE' },
    });
  });

  it('reads what changed since a version, page by page, and the version the library is at', async () => {
    const items = Array.from({ length: 130 }, (_, i) => ({
      key: `ITEM${String(i).padStart(4, '0')}`,
      version: 40,
      data: { itemType: 'journalArticle', title: `Paper ${i}` },
    }));
    const { http, calls } = network({
      '/collections?': () => ({
        body: [{ key: 'COLL0001', version: 41, data: { name: 'Analysis' } }],
        headers: { 'last-modified-version': '42' },
      }),
      '/items?': (url: string) => {
        const start = Number(new URL(url).searchParams.get('start'));
        return {
          body: items.slice(start, start + 100),
          headers: { 'last-modified-version': '42' },
        };
      },
      '/deleted?': () => ({
        body: {
          collections: ['GONE0001'],
          items: ['GONE0002', 'not a key'],
          tags: [],
        },
        headers: { 'last-modified-version': '42' },
      }),
    });
    const changes = await zoteroLibrary(http).changes('KEY', '475425', 17);
    expect(changes.version).toBe(42);
    expect(changes.items).toHaveLength(130);
    expect(changes.collections.map((c) => c.key)).toEqual(['COLL0001']);
    expect(changes.deleted).toEqual({
      collections: ['GONE0001'],
      items: ['GONE0002'],
    });
    for (const call of calls)
      expect(new URL(call.url).searchParams.get('since')).toBe('17');
    expect(
      calls
        .filter((call) => call.url.includes('/items?'))
        .map((call) => new URL(call.url).searchParams.get('start')),
    ).toEqual(['0', '100']);
    expect(calls.find((call) => call.url.includes('/items?'))!.url).toContain(
      'includeTrashed=1',
    );
  });

  it('reads the library again when it changed while being read, and says so when it will not hold still', async () => {
    let version = 50;
    const { http, calls } = network({
      '/collections?': () => ({
        body: [],
        headers: { 'last-modified-version': String(version) },
      }),
      '/items?': () => ({
        body: [],
        headers: { 'last-modified-version': String(version++ < 51 ? 51 : 51) },
      }),
      '/deleted?': () => ({
        body: {},
        headers: { 'last-modified-version': '51' },
      }),
    });
    const changes = await zoteroLibrary(http).changes('KEY', '475425', 0);
    expect(changes.version).toBe(51);
    expect(
      calls.filter((call) => call.url.includes('/collections?')),
    ).toHaveLength(2);

    let tick = 0;
    const restless = network({
      '/collections?': () => ({
        body: [],
        headers: { 'last-modified-version': String(++tick) },
      }),
      '/items?': () => ({
        body: [],
        headers: { 'last-modified-version': String(++tick) },
      }),
    });
    await expect(
      zoteroLibrary(restless.http).changes('KEY', '475425', 0),
    ).rejects.toMatchObject({
      kind: 'provider_down',
      message:
        'Your Zotero library kept changing while Axya read it. Sync again in a minute.',
    });
  });

  it("fetches an attachment's file under a cap, and refuses odd keys", async () => {
    const { http, calls } = network({
      '/items/PDFKEY01/file': Buffer.from('%PDF-1.4'),
    });
    const bytes = await zoteroLibrary(http).file(
      'KEY',
      '475425',
      'PDFKEY01',
      5_000,
    );
    expect(bytes.toString()).toBe('%PDF-1.4');
    expect(calls[0].request).toMatchObject({
      maxBytes: 5_000,
      headers: { Authorization: 'Bearer KEY' },
    });
    await expect(
      zoteroLibrary(http).file('KEY', '475425', '../../x', 5),
    ).rejects.toMatchObject({ kind: 'malformed' });
    await expect(
      zoteroLibrary(http).changes('KEY', '1/../2', 0),
    ).rejects.toMatchObject({ kind: 'malformed' });
  });
});

describe('connecting OneDrive and Zotero', () => {
  it('offers both, says which settings each needs, and sends OneDrive the PKCE challenge of the verifier it exchanges', async () => {
    expect(offeredProviders(ENV)).toEqual([
      'github',
      'drive',
      'dropbox',
      'onedrive',
      'zotero',
      'test',
    ]);
    expect(PROVIDERS.onedrive.env).toEqual([
      'MICROSOFT_CLIENT_ID',
      'MICROSOFT_CLIENT_SECRET',
    ]);
    expect(PROVIDERS.zotero.env).toEqual([
      'ZOTERO_CLIENT_KEY',
      'ZOTERO_CLIENT_SECRET',
    ]);
    expect(PROVIDERS.zotero.kinds).toEqual([]);
    const t = service();
    const { http, calls } = network({
      '/oauth2/v2.0/token': {
        access_token: 'ms-access',
        refresh_token: 'ms-refresh',
        expires_in: 3600,
      },
      '/me?': { id: 'ms-user', mail: 'euler@axya.org' },
    });
    t.connections.adapters.set(
      'onedrive',
      onedriveAdapter(http, {
        clientId: 'ms-client',
        clientSecret: 'ms-secret',
      }),
    );
    const { authorize_url } = await t.connections.start(euler, 'onedrive', {});
    const url = new URL(authorize_url);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://axya.org/connect/onedrive',
    );
    const state = url.searchParams.get('state')!;
    await t.connections.finish(euler, 'onedrive', { code: 'c', state });
    const verifier = new URLSearchParams(calls[0].request.body).get(
      'code_verifier',
    )!;
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
      url.searchParams.get('code_challenge'),
    );
    const [row] = t.store.connections;
    expect(openToken(row.sealed_access, tokenKey(KEY)!)).toBe('ms-access');
    expect(row.sealed_access).not.toContain('ms-access');
  });

  it("connects Zotero with the request token in place of a state value, keeps the token's secret sealed, and refuses the round trip to anyone else", async () => {
    const t = service();
    const { http } = network({
      '/oauth/request': 'oauth_token=reqtoken123&oauth_token_secret=reqsecret',
      '/oauth/access':
        'oauth_token=APIKEY&oauth_token_secret=APIKEY&userID=475425',
      '/keys/APIKEY': { userID: 475425, username: 'euler' },
    });
    t.connections.adapters.set(
      'zotero',
      zoteroAdapter(http, {
        clientId: 'zotero-client',
        clientSecret: 'zotero-secret',
      }),
    );
    const { authorize_url } = await t.connections.start(euler, 'zotero', {
      return_to: '/settings/connections',
    });
    expect(new URL(authorize_url).searchParams.get('oauth_token')).toBe(
      'reqtoken123',
    );
    const [state] = [...t.store.states.values()];
    expect(state.id).toBe(stateId('reqtoken123'));
    expect(state.sealed_verifier).not.toContain('reqsecret');
    expect(openToken(state.sealed_verifier, tokenKey(KEY)!)).toBe('reqsecret');
    // Another person cannot finish it, and a refused try uses it up.
    await expect(
      t.connections.finish(gauss, 'zotero', {
        code: 'v',
        state: 'reqtoken123',
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(t.store.states.size).toBe(0);

    await t.connections.start(euler, 'zotero', {});
    const done = await t.connections.finish(euler, 'zotero', {
      code: 'verifier9',
      state: 'reqtoken123',
    });
    expect(done).toMatchObject({ provider: 'zotero', account: 'euler' });
    const [row] = t.store.connections;
    expect(row).toMatchObject({
      provider: 'zotero',
      account_id: '475425',
      access_expires_at: null,
      sealed_refresh: null,
    });
    expect(openToken(row.sealed_access, tokenKey(KEY)!)).toBe('APIKEY');
    // A key that does not expire is used as it is.
    expect(await t.connections.accessToken(row.id)).toBe('APIKEY');
    const overview = await t.connections.overview('euler');
    expect(overview.providers.find((p) => p.id === 'zotero')).toMatchObject({
      library: true,
      kinds: [],
      connected: { account: 'euler', sync: null },
    });
    expect(JSON.stringify(overview)).not.toContain('APIKEY');
  });

  it('refuses a malformed request token, and says plainly when Zotero cannot start the round trip', async () => {
    const t = service();
    const { http } = network({
      '/oauth/request': new ProviderError(
        'provider_down',
        'Zotero is having trouble. Try again in a few minutes.',
        503,
      ),
    });
    t.connections.adapters.set(
      'zotero',
      zoteroAdapter(http, {
        clientId: 'zotero-client',
        clientSecret: 'zotero-secret',
      }),
    );
    await expect(
      t.connections.start(euler, 'zotero', {}),
    ).rejects.toMatchObject({
      status: 502,
      message: 'Zotero is having trouble. Try again in a few minutes.',
    });
    await expect(
      t.connections.finish(euler, 'zotero', { code: 'v', state: 'x"; drop' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(t.events.some((event) => event.reason === 'malformed_state')).toBe(
      true,
    );
  });
});

describe('a Zotero item as the library reads it', () => {
  const article: ZoteroItemData = {
    itemType: 'journalArticle',
    title: '  On the   Basel problem ',
    creators: [
      { creatorType: 'author', firstName: 'Leonhard', lastName: 'Euler' },
      { creatorType: 'editor', firstName: 'Jakob', lastName: 'Bernoulli' },
      { creatorType: 'author', name: 'Academia Petropolitana' },
      { creatorType: 'translator', firstName: 'Ann', lastName: 'Other' },
    ],
    date: '1740-12-05',
    publicationTitle: 'Commentarii academiae scientiarum Petropolitanae',
    volume: '7',
    pages: '123-134',
    DOI: 'https://doi.org/10.1000/Basel.1740',
    extra: 'Citation Key: euler1740\nPMID: 0012345',
    tags: [{ tag: 'Series' }, { tag: 'series' }, { tag: ' zeta ', type: 1 }],
    collections: ['COLL0001'],
  };

  it('reads its kind, people, date, venue, and identifiers', () => {
    expect(citationOf(article)).toMatchObject({
      type: 'article',
      key: 'euler1740',
      title: 'On the Basel problem',
      authors: ['Leonhard Euler', 'Academia Petropolitana'],
      editors: ['Jakob Bernoulli'],
      year: 1740,
      month: 12,
      venue: 'Commentarii academiae scientiarum Petropolitanae',
      volume: '7',
      pages: '123–134',
      doi: '10.1000/Basel.1740',
      pmid: '12345',
      arxivId: null,
    });
  });

  it('finds an arXiv id wherever Zotero keeps one, and takes arXiv as no venue', () => {
    expect(
      citationOf({
        itemType: 'preprint',
        title: 'A',
        archiveID: 'arXiv:2101.00001v2',
        repository: 'arXiv',
      }),
    ).toMatchObject({ type: 'preprint', arxivId: '2101.00001', venue: null });
    expect(
      citationOf({
        itemType: 'preprint',
        title: 'A',
        extra: 'arXiv: hep-th/9901001',
      })?.arxivId,
    ).toBe('hep-th/9901001');
    expect(
      citationOf({
        itemType: 'journalArticle',
        title: 'A',
        url: 'https://arxiv.org/abs/2401.01234v3',
      })?.arxivId,
    ).toBe('2401.01234');
    expect(
      citationOf({
        itemType: 'journalArticle',
        title: 'A',
        DOI: '10.48550/arXiv.2401.01234',
      }),
    ).toMatchObject({ doi: null, arxivId: '2401.01234' });
    expect(
      citationOf({
        itemType: 'preprint',
        title: 'A',
        publicationTitle: 'Inventiones',
      })?.type,
    ).toBe('article');
  });

  it('is not a work when it is an attachment, a note, or untitled', () => {
    expect(
      citationOf({ itemType: 'attachment', title: 'Full text PDF' }),
    ).toBeNull();
    expect(citationOf({ itemType: 'note' })).toBeNull();
    expect(citationOf({ itemType: 'book', title: '   ' })).toBeNull();
    expect(citationOf({ itemType: 'webpage', title: 'Notes' })?.type).toBe(
      'misc',
    );
  });

  it('keeps each tag once, whatever its case, and dates in the forms Zotero allows', () => {
    expect(tagsOf(article)).toEqual(['Series', 'zeta']);
    expect(
      tagsOf({
        tags: Array.from({ length: 40 }, (_, i) => ({ tag: `t${i}` })),
      }),
    ).toHaveLength(30);
    expect(dateOf('March 2021')).toEqual({ year: 2021, month: 3 });
    expect(dateOf('2019')).toEqual({ year: 2019, month: null });
    expect(dateOf('')).toEqual({ year: null, month: null });
  });

  it('fetches only a PDF stored at Zotero with an item to belong to', () => {
    const pdf = {
      itemType: 'attachment',
      contentType: 'application/pdf',
      linkMode: 'imported_file',
      parentItem: 'ITEM0001',
    };
    expect(isStoredPdf(pdf)).toBe(true);
    expect(isStoredPdf({ ...pdf, linkMode: 'linked_file' })).toBe(false);
    expect(isStoredPdf({ ...pdf, contentType: 'text/html' })).toBe(false);
    expect(isStoredPdf({ ...pdf, parentItem: false })).toBe(false);
  });

  it('puts every parent collection before its children', () => {
    const c = (
      key: string,
      parent: string | false = false,
    ): ZoteroCollection => ({
      key,
      version: 1,
      data: { name: key, parentCollection: parent },
    });
    const order = parentsFirst([
      c('CHILD001', 'MIDDLE01'),
      c('MIDDLE01', 'ROOT0001'),
      c('ROOT0001'),
      c('ORPHAN01', 'MISSING1'),
    ]);
    expect(order.map((x) => x.key)).toEqual([
      'ROOT0001',
      'MIDDLE01',
      'CHILD001',
      'ORPHAN01',
    ]);
  });
});

/** The library and the records in memory, with the database's rules where the sync relies on them. */
class MemoryZoteroStore implements ZoteroStore {
  constructor(private readonly connections: MemoryConnectionsStore) {}
  rows: ZoteroRecordRow[] = [];
  libraries = new Map<string, string>();
  folderRows: Array<{
    id: string;
    library_id: string;
    parent_id: string | null;
    name: string;
  }> = [];
  papers = new Map<string, PaperData & { id: string }>();
  itemRows: Array<{
    id: string;
    library_id: string;
    paper_id: string;
    cite_key: string;
    pdf_id: string | null;
  }> = [];
  tagRows: Array<{
    id: string;
    library_id: string;
    name: string;
    name_key: string;
  }> = [];
  itemTags = new Set<string>();
  itemFolders = new Set<string>();

  connection(id: string) {
    return this.connections.connectionById(id);
  }
  claim(id: string, staleBefore: Date, now: Date) {
    const row = this.connections.connections.find((c) => c.id === id) as
      Record<string, unknown> | undefined;
    if (!row) return Promise.resolve(false);
    const held = row.sync_claimed_at as Date | null | undefined;
    if (held && held >= staleBefore) return Promise.resolve(false);
    Object.assign(row, {
      sync_claimed_at: now,
      sync_status: 'syncing',
      sync_error: null,
    });
    return Promise.resolve(true);
  }
  updateSync(id: string, patch: SyncPatch) {
    const row = this.connections.connections.find((c) => c.id === id);
    if (row) Object.assign(row, patch);
    return Promise.resolve();
  }
  records(connectionId: string) {
    return Promise.resolve(
      this.rows
        .filter((r) => r.connection_id === connectionId)
        .map((r) => ({ ...r })),
    );
  }
  putRecord(row: NewRecord) {
    const at = this.rows.findIndex(
      (r) =>
        r.connection_id === row.connection_id &&
        r.kind === row.kind &&
        r.key === row.key,
    );
    const saved = { ...row, id: at >= 0 ? this.rows[at].id : randomUUID() };
    if (at >= 0) this.rows[at] = saved;
    else this.rows.push(saved);
    return Promise.resolve({ ...saved });
  }
  dropRecord(connectionId: string, kind: RecordKind, key: string) {
    this.rows = this.rows.filter(
      (r) =>
        !(r.connection_id === connectionId && r.kind === kind && r.key === key),
    );
    return Promise.resolve();
  }
  recordOfItem(userId: string, itemId: string) {
    const mine = new Set(
      this.connections.connections
        .filter((c) => c.user_id === userId && c.provider === 'zotero')
        .map((c) => c.id),
    );
    return Promise.resolve(
      this.rows.find(
        (r) =>
          r.kind === 'item' &&
          r.item_id === itemId &&
          mine.has(r.connection_id),
      ) ?? null,
    );
  }
  libraryOf(userId: string) {
    if (!this.libraries.has(userId))
      this.libraries.set(userId, `library-${userId}`);
    return Promise.resolve(this.libraries.get(userId)!);
  }
  folders(libraryId: string) {
    return Promise.resolve(
      this.folderRows
        .filter((f) => f.library_id === libraryId)
        .map(({ id, parent_id, name }) => ({ id, parent_id, name })),
    );
  }
  createFolder(libraryId: string, parentId: string | null, name: string) {
    const id = randomUUID();
    this.folderRows.push({
      id,
      library_id: libraryId,
      parent_id: parentId,
      name,
    });
    return Promise.resolve(id);
  }
  updateFolder(id: string, patch: { name: string; parent_id: string | null }) {
    Object.assign(this.folderRows.find((f) => f.id === id) ?? {}, patch);
    return Promise.resolve();
  }
  deleteFolder(id: string) {
    // Folders inside go with it, and every record that pointed at one loses its folder (ON DELETE SET NULL).
    const gone = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const f of this.folderRows)
        if (f.parent_id && gone.has(f.parent_id) && !gone.has(f.id)) {
          gone.add(f.id);
          grew = true;
        }
    }
    this.folderRows = this.folderRows.filter((f) => !gone.has(f.id));
    for (const r of this.rows)
      if (r.folder_id && gone.has(r.folder_id)) r.folder_id = null;
    for (const link of [...this.itemFolders])
      if (gone.has(link.split('|')[1])) this.itemFolders.delete(link);
    return Promise.resolve();
  }
  items(libraryId: string): Promise<KnownItem[]> {
    return Promise.resolve(
      this.itemRows
        .filter((i) => i.library_id === libraryId)
        .map((i) => {
          const paper = this.papers.get(i.paper_id)!;
          return {
            id: i.id,
            cite_key: i.cite_key,
            pdf_id: i.pdf_id,
            paper: {
              id: paper.id,
              title: paper.title as string,
              doi: (paper.doi as string | null) ?? null,
              arxiv_id: (paper.arxiv_id as string | null) ?? null,
              sort_title: paper.sort_title as string,
              year: (paper.year as number | null) ?? null,
              first_author: (paper.first_author as string | null) ?? null,
              library_id: (paper.library_id as string | null) ?? null,
            },
          };
        }),
    );
  }
  catalogue(keys: string[]) {
    return Promise.resolve(
      new Map(
        [...this.papers.values()]
          .filter((p) => p.origin === 'index' && keys.includes(p.paper_key!))
          .map((p) => [p.paper_key!, p.id]),
      ),
    );
  }
  createPaper(data: PaperData) {
    const id = randomUUID();
    this.papers.set(id, { ...data, id });
    return Promise.resolve(id);
  }
  updatePaper(id: string, data: PaperData) {
    const paper = this.papers.get(id);
    if (paper && paper.origin === 'person') Object.assign(paper, data);
    return Promise.resolve();
  }
  createItem(row: {
    library_id: string;
    paper_id: string;
    added_by: string;
    cite_key: string;
  }) {
    if (
      this.itemRows.some(
        (i) =>
          i.library_id === row.library_id &&
          i.cite_key.toLowerCase() === row.cite_key.toLowerCase(),
      )
    )
      throw new Error('cite key taken');
    const id = randomUUID();
    this.itemRows.push({
      id,
      library_id: row.library_id,
      paper_id: row.paper_id,
      cite_key: row.cite_key,
      pdf_id: null,
    });
    return Promise.resolve(id);
  }
  deleteItem(libraryId: string, itemId: string) {
    const item = this.itemRows.find(
      (i) => i.id === itemId && i.library_id === libraryId,
    );
    if (!item) return Promise.resolve();
    this.removeItemHere(itemId);
    const paper = this.papers.get(item.paper_id);
    if (
      paper?.library_id === libraryId &&
      !this.itemRows.some((i) => i.paper_id === item.paper_id)
    )
      this.papers.delete(item.paper_id);
    return Promise.resolve();
  }
  /** What the person's own delete does: the item goes, and its record loses it. */
  removeItemHere(itemId: string) {
    this.itemRows = this.itemRows.filter((i) => i.id !== itemId);
    for (const r of this.rows) if (r.item_id === itemId) r.item_id = null;
  }
  setItemPdf(itemId: string, pdfId: string) {
    const item = this.itemRows.find((i) => i.id === itemId);
    if (item && !item.pdf_id) item.pdf_id = pdfId;
    return Promise.resolve();
  }
  identifiersOf(itemId: string) {
    const item = this.itemRows.find((i) => i.id === itemId);
    const paper = item ? this.papers.get(item.paper_id) : undefined;
    return Promise.resolve(
      paper
        ? {
            doi: (paper.doi as string | null) ?? null,
            arxiv_id: (paper.arxiv_id as string | null) ?? null,
          }
        : null,
    );
  }
  tags(libraryId: string) {
    return Promise.resolve(
      this.tagRows
        .filter((t) => t.library_id === libraryId)
        .map(({ id, name_key }) => ({ id, name_key })),
    );
  }
  createTag(libraryId: string, name: string) {
    const existing = this.tagRows.find(
      (t) => t.library_id === libraryId && t.name_key === name.toLowerCase(),
    );
    if (existing) return Promise.resolve(existing.id);
    const id = randomUUID();
    this.tagRows.push({
      id,
      library_id: libraryId,
      name,
      name_key: name.toLowerCase(),
    });
    return Promise.resolve(id);
  }
  file(
    itemId: string,
    change: {
      addTags: string[];
      removeTags: string[];
      addFolders: string[];
      removeFolders: string[];
    },
  ) {
    for (const id of change.addTags) this.itemTags.add(`${itemId}|${id}`);
    for (const id of change.removeTags) this.itemTags.delete(`${itemId}|${id}`);
    for (const id of change.addFolders) this.itemFolders.add(`${itemId}|${id}`);
    for (const id of change.removeFolders)
      this.itemFolders.delete(`${itemId}|${id}`);
    return Promise.resolve();
  }

  /* What the tests read. */
  paperOf(itemId: string) {
    const item = this.itemRows.find((i) => i.id === itemId)!;
    return this.papers.get(item.paper_id)!;
  }
  tagNamesOf(itemId: string) {
    return this.tagRows
      .filter((t) => this.itemTags.has(`${itemId}|${t.id}`))
      .map((t) => t.name)
      .sort();
  }
  folderNamesOf(itemId: string) {
    return this.folderRows
      .filter((f) => this.itemFolders.has(`${itemId}|${f.id}`))
      .map((f) => f.name)
      .sort();
  }
  itemOf(key: string) {
    return (
      this.rows.find((r) => r.kind === 'item' && r.key === key)?.item_id ?? null
    );
  }
}

describe('syncing Zotero into the library', () => {
  const item = (
    key: string,
    version: number,
    data: ZoteroItemData,
  ): ZoteroItem => ({ key, version, data: { key, ...data } });
  const collection = (
    key: string,
    version: number,
    name: string,
    parent: string | false = false,
  ): ZoteroCollection => ({
    key,
    version,
    data: { name, parentCollection: parent },
  });
  const nothing = (version: number): ZoteroChanges => ({
    version,
    collections: [],
    items: [],
    deleted: { collections: [], items: [] },
    truncated: false,
  });

  async function setup() {
    const t = service();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const row = await t.store.saveConnection({
      user_id: 'euler',
      provider: 'zotero',
      account_id: '475425',
      account_label: 'euler',
      sealed_access: (await import('./oauth')).sealToken(
        'APIKEY',
        tokenKey(KEY)!,
      ),
      sealed_refresh: null,
      access_expires_at: null,
      refresh_expires_at: null,
      status: 'active',
      last_error: null,
    });
    const store = new MemoryZoteroStore(t.store);
    const sync = new ZoteroSyncService(
      {} as never,
      t.plans as never,
      t.connections,
    );
    sync.store = store;
    const asked: number[] = [];
    let next: ZoteroChanges | Error = nothing(0);
    sync.api = {
      changes: (_key, _user, since) => {
        asked.push(since);
        return next instanceof Error
          ? Promise.reject(next)
          : Promise.resolve(next);
      },
      file: () => Promise.resolve(Buffer.from('%PDF-1.7 the paper')),
    };
    const run = async (changes: ZoteroChanges | Error) => {
      next = changes;
      await sync.syncNow('euler');
      await sync.settled(row.id);
      return t.store.connections[0] as typeof row & Record<string, unknown>;
    };
    return { ...t, conn: t.store, row, store, sync, asked, run };
  }

  it('brings collections in as nested folders, items as papers with their tags and folders, and remembers the version', async () => {
    const t = await setup();
    // A paper the person already saved is taken as Zotero's, not saved twice; one the catalogue knows is linked to it.
    const known = await t.store.createPaper({
      paper_key: 'doi:10.1000/known',
      origin: 'index',
      title: 'Known',
      doi: '10.1000/known',
      sort_title: 'known',
      authors: [],
    });
    const saved = await t.store.createPaper({
      paper_key: 'own:1',
      origin: 'person',
      library_id: 'library-euler',
      title: 'Ideal theory in rings',
      doi: '10.1000/noether',
      sort_title: 'ideal theory in rings',
      authors: ['Emmy Noether'],
    });
    const savedItem = await t.store.createItem({
      library_id: 'library-euler',
      paper_id: saved,
      added_by: 'euler',
      cite_key: 'noether1921ideal',
    });
    const after = await t.run({
      version: 120,
      collections: [
        collection('CHILD001', 100, 'Zeta', 'ROOT0001'),
        collection('ROOT0001', 100, 'Analysis'),
      ],
      items: [
        item('BASEL001', 110, {
          itemType: 'journalArticle',
          title: 'On the Basel problem',
          creators: [
            { creatorType: 'author', lastName: 'Euler', firstName: 'Leonhard' },
          ],
          date: '1740',
          DOI: '10.1000/basel',
          tags: [{ tag: 'series' }],
          collections: ['CHILD001'],
        }),
        item('KNOWN001', 111, {
          itemType: 'journalArticle',
          title: 'Known',
          DOI: '10.1000/KNOWN',
          collections: ['ROOT0001'],
        }),
        item('NOETHER1', 112, {
          itemType: 'journalArticle',
          title: 'Ideal theory in rings',
          DOI: '10.1000/noether',
          tags: [{ tag: 'algebra' }],
        }),
        item('PDFATT01', 113, {
          itemType: 'attachment',
          parentItem: 'BASEL001',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
          filename: 'Euler 1740.pdf',
        }),
        item('NOTITLE1', 114, { itemType: 'book', title: '' }),
      ],
      deleted: { collections: [], items: [] },
      truncated: false,
    });
    expect(t.asked).toEqual([0]);
    expect(after).toMatchObject({
      sync_status: 'ready',
      sync_cursor: '120',
      sync_error: null,
      sync_claimed_at: null,
    });
    expect(after.sync_summary).toEqual({
      added: 2,
      updated: 0,
      removed: 0,
      folders: 2,
      skipped: 1,
      truncated: false,
    });
    const root = t.store.folderRows.find((f) => f.name === 'Analysis')!;
    expect(t.store.folderRows.find((f) => f.name === 'Zeta')).toMatchObject({
      parent_id: root.id,
    });
    const basel = t.store.itemOf('BASEL001')!;
    expect(t.store.paperOf(basel)).toMatchObject({
      title: 'On the Basel problem',
      origin: 'person',
      pending_key: 'doi:10.1000/basel',
      year: 1740,
    });
    expect(t.store.tagNamesOf(basel)).toEqual(['series']);
    expect(t.store.folderNamesOf(basel)).toEqual(['Zeta']);
    expect(t.store.paperOf(t.store.itemOf('KNOWN001')!).id).toBe(known);
    expect(t.store.itemOf('NOETHER1')).toBe(savedItem);
    expect(t.store.tagNamesOf(savedItem)).toEqual(['algebra']);
    expect(t.store.rows.find((r) => r.key === 'BASEL001')).toMatchObject({
      pdf_key: 'PDFATT01',
      pdf_name: 'Euler 1740.pdf',
    });
    // Nothing of the key is kept in a record or the summary.
    expect(JSON.stringify([t.store.rows, after.sync_summary])).not.toContain(
      'APIKEY',
    );
  });

  it("asks only for what changed since, and follows Zotero's changes while leaving the person's own alone", async () => {
    const t = await setup();
    await t.run({
      version: 10,
      collections: [
        collection('COLLA001', 5, 'Reading'),
        collection('COLLB001', 5, 'Done'),
      ],
      items: [
        item('ITEMA001', 6, {
          itemType: 'journalArticle',
          title: 'First',
          tags: [{ tag: 'old' }, { tag: 'kept' }],
          collections: ['COLLA001'],
        }),
        item('ITEMB001', 7, { itemType: 'journalArticle', title: 'Second' }),
        item('ITEMC001', 8, { itemType: 'journalArticle', title: 'Third' }),
        item('ATTACH01', 9, {
          itemType: 'attachment',
          parentItem: 'ITEMA001',
          contentType: 'application/pdf',
          linkMode: 'imported_url',
          filename: 'first.pdf',
        }),
      ],
      deleted: { collections: [], items: [] },
      truncated: false,
    });
    const first = t.store.itemOf('ITEMA001')!;
    // The person adds their own tag and folder, and deletes the third paper here.
    const mine = await t.store.createTag('library-euler', 'mine');
    const myFolder = await t.store.createFolder('library-euler', null, 'Mine');
    await t.store.file(first, {
      addTags: [mine],
      removeTags: [],
      addFolders: [myFolder],
      removeFolders: [],
    });
    t.store.removeItemHere(t.store.itemOf('ITEMC001')!);

    const after = await t.run({
      version: 20,
      collections: [collection('COLLA001', 15, 'Reading now', 'COLLB001')],
      items: [
        item('ITEMA001', 16, {
          itemType: 'journalArticle',
          title: 'First, revised',
          DOI: '10.1000/first',
          tags: [{ tag: 'kept' }, { tag: 'new' }],
          collections: ['COLLB001'],
        }),
        item('ITEMB001', 17, {
          itemType: 'journalArticle',
          title: 'Second',
          deleted: 1,
        }),
        item('ITEMC001', 18, {
          itemType: 'journalArticle',
          title: 'Third, changed',
        }),
      ],
      deleted: { collections: [], items: ['ATTACH01'] },
      truncated: false,
    });
    expect(t.asked).toEqual([0, 10]);
    expect(after.sync_cursor).toBe('20');
    expect(after.sync_summary).toMatchObject({
      added: 0,
      updated: 1,
      removed: 1,
    });
    expect(t.store.paperOf(first)).toMatchObject({
      title: 'First, revised',
      doi: '10.1000/first',
      pending_key: 'doi:10.1000/first',
    });
    expect(t.store.tagNamesOf(first)).toEqual(['kept', 'mine', 'new']);
    expect(t.store.folderNamesOf(first)).toEqual(['Done', 'Mine']);
    const done = t.store.folderRows.find((f) => f.name === 'Done')!;
    expect(
      t.store.folderRows.find((f) => f.name === 'Reading now'),
    ).toMatchObject({ parent_id: done.id });
    // Trashed in Zotero: gone here, its record with it.
    expect(t.store.itemOf('ITEMB001')).toBeNull();
    expect(t.store.rows.some((r) => r.key === 'ITEMB001')).toBe(false);
    // Deleted here by the person: not brought back.
    expect(t.store.rows.find((r) => r.key === 'ITEMC001')).toMatchObject({
      item_id: null,
      version: 18,
    });
    expect(
      t.store.itemRows.some(
        (i) => t.store.papers.get(i.paper_id)?.title === 'Third, changed',
      ),
    ).toBe(false);
    // Its PDF deleted in Zotero: the paper has none to fetch.
    expect(t.store.rows.find((r) => r.key === 'ITEMA001')).toMatchObject({
      pdf_key: null,
      pdf_name: null,
    });

    // A collection deleted in Zotero takes its folder, and its papers stay.
    await t.run({
      ...nothing(30),
      deleted: { collections: ['COLLB001'], items: [] },
    });
    expect(t.store.folderRows.map((f) => f.name).sort()).toEqual(['Mine']);
    expect(t.store.itemOf('ITEMA001')).toBe(first);
  });

  it('takes the same paper twice in Zotero once, and a folder of the same name as the collection it is', async () => {
    const t = await setup();
    const existing = await t.store.createFolder(
      'library-euler',
      null,
      'analysis',
    );
    await t.run({
      version: 5,
      collections: [collection('COLL0001', 1, 'Analysis')],
      items: [
        item('TWIN0001', 2, {
          itemType: 'journalArticle',
          title: 'Twin',
          DOI: '10.1000/twin',
        }),
        item('TWIN0002', 3, {
          itemType: 'journalArticle',
          title: 'Twin copy',
          DOI: '10.1000/TWIN',
        }),
      ],
      deleted: { collections: [], items: [] },
      truncated: false,
    });
    expect(t.store.folderRows).toHaveLength(1);
    expect(t.store.rows.find((r) => r.key === 'COLL0001')?.folder_id).toBe(
      existing,
    );
    expect(t.store.itemRows).toHaveLength(1);
    expect(t.conn.connections[0].sync_summary).toMatchObject({
      added: 1,
      skipped: 1,
    });
  });

  it('says in a sentence why a sync failed, keeps the version, and asks for the account again when Zotero refuses the key', async () => {
    const t = await setup();
    await t.run({ ...nothing(7) });
    const failed = await t.run(
      new ProviderError(
        'provider_down',
        'Zotero is having trouble. Try again in a few minutes.',
        503,
      ),
    );
    expect(failed).toMatchObject({
      sync_status: 'failed',
      sync_error: 'Zotero is having trouble. Try again in a few minutes.',
      sync_cursor: '7',
      status: 'active',
    });
    const odd = await t.run(new TypeError('boom'));
    expect(odd.sync_error).toBe(
      'Your Zotero library could not be synced. Try again.',
    );
    const refused = await t.run(
      new ProviderError('refused', 'Zotero refused the request.', 403),
    );
    expect(refused).toMatchObject({
      sync_status: 'failed',
      sync_error: 'Zotero stopped accepting Axya. Connect it again.',
      status: 'reconnect',
    });
    await expect(t.sync.syncNow('euler')).rejects.toMatchObject({
      status: 409,
    });
    const overview = await t.connections.overview('euler');
    expect(
      overview.providers.find((p) => p.id === 'zotero')?.connected?.sync,
    ).toMatchObject({
      status: 'failed',
      error: 'Zotero stopped accepting Axya. Connect it again.',
    });
  });

  it('runs one sync at a time for an account', async () => {
    const t = await setup();
    let release!: () => void;
    t.sync.api.changes = () =>
      new Promise((resolve) => (release = () => resolve(nothing(3))));
    await t.sync.syncNow('euler');
    await t.sync.syncNow('euler');
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await t.sync.settled(t.row.id);
    expect(t.conn.connections[0]).toMatchObject({
      sync_status: 'ready',
      sync_cursor: '3',
    });
  });

  it("fetches a paper's Zotero PDF into a chat as an upload, within the plan's size", async () => {
    const t = await setup();
    await t.run({
      version: 4,
      collections: [],
      items: [
        item('PAPER001', 1, {
          itemType: 'journalArticle',
          title: 'With a PDF',
          DOI: '10.1000/pdf',
        }),
        item('PDFKEY01', 2, {
          itemType: 'attachment',
          parentItem: 'PAPER001',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
          filename: 'with/a pdf.pdf',
        }),
        item('NOPDF001', 3, { itemType: 'journalArticle', title: 'Without' }),
      ],
      deleted: { collections: [], items: [] },
      truncated: false,
    });
    const uploads: Array<{ key: string; bytes: Buffer }> = [];
    const created: Array<Record<string, unknown>> = [];
    const storage = {
      getEnv: () => 'test',
      uploadFile: (key: string, bytes: Buffer) => (
        uploads.push({ key, bytes }),
        Promise.resolve()
      ),
    };
    const pdfs = {
      ensureRoom: jest.fn().mockResolvedValue(undefined),
      createPDF: (record: Record<string, unknown>) => (
        created.push(record),
        Promise.resolve({ id: 'pdf-1', file_name: record.fileName })
      ),
    };
    const sync = new ZoteroSyncService(
      {} as never,
      t.plans as never,
      t.connections,
      storage as never,
      pdfs as never,
    );
    sync.store = t.store;
    let cap = 0;
    sync.api = {
      ...t.sync.api,
      file: (_k, _u, key, max) => (
        (cap = max),
        key === 'PDFKEY01'
          ? Promise.resolve(Buffer.from('%PDF-1.7 Basel'))
          : Promise.reject(new Error())
      ),
    };
    sync.canWrite = (userId, chatId) =>
      chatId === 'chat-1' ? Promise.resolve() : Promise.reject(new Error('no'));
    const paper = t.store.itemOf('PAPER001')!;
    const answer = await sync.pdfToChat('euler', paper, 'chat-1');
    expect(answer).toEqual({
      pdf_id: 'pdf-1',
      chat_id: 'chat-1',
      file_name: 'with a pdf.pdf',
    });
    expect(cap).toBe(PLAN_TABLE.max.limits.upload_bytes);
    expect(created[0]).toMatchObject({
      chatId: 'chat-1',
      sourceType: 'zotero',
      doi: '10.1000/pdf',
      uploadedBy: 'euler',
      fileSize: 14,
    });
    expect(pdfs.ensureRoom).toHaveBeenCalledWith('euler', 'chat-1', 14);
    expect(uploads[0].bytes.toString()).toBe('%PDF-1.7 Basel');
    expect(t.store.itemRows.find((i) => i.id === paper)?.pdf_id).toBe('pdf-1');
    expect(t.plans.count).toHaveBeenCalledWith(
      'euler',
      'files_uploaded',
      1,
      null,
    );
    await expect(
      sync.pdfToChat('euler', t.store.itemOf('NOPDF001')!, 'chat-1'),
    ).rejects.toMatchObject({
      status: 404,
      message: 'This paper has no PDF in Zotero.',
    });
    await expect(
      sync.pdfToChat('gauss', paper, 'chat-1'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(sync.pdfToChat('euler', paper, 'chat-2')).rejects.toThrow(
      'no',
    );

    sync.api.file = () =>
      Promise.reject(
        new ProviderError(
          'malformed',
          'Zotero sent more than Axya reads at once.',
        ),
      );
    await expect(
      sync.pdfToChat('euler', paper, 'chat-1'),
    ).rejects.toMatchObject({
      status: 413,
      message: 'This PDF is larger than the 150 MB Max reads.',
    });
    sync.api.file = () => Promise.resolve(Buffer.from('<html>'));
    await expect(
      sync.pdfToChat('euler', paper, 'chat-1'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'Zotero sent a file that is not a PDF.',
    });
  });
});
