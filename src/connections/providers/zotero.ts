/**
 * Zotero, through its Web API v3. Connecting is OAuth 1.0a with HMAC-SHA1 (oauth1.ts): the server asks www.zotero.org for a request token, the browser approves a new API key there with read access to the personal library and nothing else (no notes, no writing, no groups), and Zotero sends it back to the site's own page with the request token and a verifier, which the server trades for the key and the account's user id. The key does not expire and has no refresh; it is kept sealed as the connection's access token, sent as a Bearer token (so the guarded fetch drops it on a redirect to another host, as a file download is), and deleted at Zotero on disconnect.
 *
 * Zotero links nothing to a chat or a project: what this file also gives is the library's changes since a version, for zotero/zotero-sync.service.ts, and one attachment's file. Changes are read as Zotero's syncing guide has it: every request is asked `since` the version the last finished sync reached, the `Last-Modified-Version` of each answer is compared, and a library that changed while it was being read is read again.
 */
import { ProviderError, type TokenSet } from '../oauth';
import { oauth1Header } from './oauth1';
import { jsonOf, type Http, type ProviderAdapter } from './provider';

const SITE = 'https://www.zotero.org';
const API = 'https://api.zotero.org';
/** A Zotero object key: eight capital letters and digits. */
export const ZOTERO_KEY = /^[A-Z0-9]{8}$/;
/** A Zotero user id. */
export const ZOTERO_USER = /^\d{1,12}$/;
/** A request token as Zotero sends it back to the site's page in place of a state value. */
export const REQUEST_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
/** What the new key may do: read the personal library, nothing else. */
const PERMISSIONS = {
  library_access: '1',
  notes_access: '0',
  write_access: '0',
  all_groups: 'none',
  name: 'Axya',
};
/** One answer holds at most this many objects. */
const PAGE = 100;
/** A sync reads at most this many collections and items. */
export const MAX_OBJECTS = 25_000;

export interface ZoteroCollection {
  key: string;
  version: number;
  data: {
    name?: string;
    parentCollection?: string | false;
    deleted?: boolean | number;
  };
}

export interface ZoteroCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/** An item's data as the API gives it; only the fields Axya reads are named. */
export interface ZoteroItemData {
  key?: string;
  itemType?: string;
  title?: string;
  creators?: ZoteroCreator[];
  date?: string;
  publicationTitle?: string;
  bookTitle?: string;
  proceedingsTitle?: string;
  conferenceName?: string;
  university?: string;
  institution?: string;
  repository?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  edition?: string;
  ISBN?: string;
  ISSN?: string;
  DOI?: string;
  url?: string;
  abstractNote?: string;
  extra?: string;
  archiveID?: string;
  tags?: Array<{ tag?: string; type?: number }>;
  collections?: string[];
  parentItem?: string | false;
  linkMode?: string;
  contentType?: string;
  filename?: string;
  deleted?: boolean | number;
}

export interface ZoteroItem {
  key: string;
  version: number;
  data: ZoteroItemData;
}

export interface ZoteroChanges {
  /** The library's version these changes bring it to. */
  version: number;
  collections: ZoteroCollection[];
  items: ZoteroItem[];
  deleted: { collections: string[]; items: string[] };
  /** The library holds more than Axya reads (MAX_OBJECTS); the rest is left out. */
  truncated: boolean;
}

/** The library changed while it was being read: read it again. */
export class LibraryMoved extends Error {}

/** A form-encoded answer of the OAuth steps as a map. */
function formOf(buffer: Buffer): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(buffer.toString('utf8')));
}

export interface ZoteroLibrary {
  changes(
    apiKey: string,
    userId: string,
    since: number,
  ): Promise<ZoteroChanges>;
  file(
    apiKey: string,
    userId: string,
    attachment: string,
    maxBytes: number,
  ): Promise<Buffer>;
}

const headers = (apiKey: string) => ({
  Authorization: `Bearer ${apiKey}`,
  'Zotero-API-Version': '3',
});

export function zoteroLibrary(http: Http): ZoteroLibrary {
  /** Every page of one kind of object changed since `since`, with the library version each answer said. */
  const pages = async <T>(
    apiKey: string,
    path: string,
    seen: { version: number | null },
    room: number,
  ): Promise<{ objects: T[]; truncated: boolean }> => {
    const objects: T[] = [];
    for (let start = 0; ; start += PAGE) {
      const answer = await http(`${API}${path}&limit=${PAGE}&start=${start}`, {
        headers: headers(apiKey),
      });
      note(seen, answer.headers);
      const page = jsonOf<T[]>('zotero', answer.buffer);
      if (!Array.isArray(page))
        throw new ProviderError(
          'malformed',
          'Zotero sent an answer Axya could not read.',
        );
      objects.push(...page);
      if (page.length < PAGE) return { objects, truncated: false };
      if (objects.length >= room)
        return { objects: objects.slice(0, room), truncated: true };
    }
  };
  /** Keeps the first answer's library version and refuses an answer from a later one. */
  const note = (
    seen: { version: number | null },
    answered: Record<string, string> | undefined,
  ) => {
    const version = Number(answered?.['last-modified-version']);
    if (!Number.isInteger(version) || version < 0) return;
    if (seen.version === null) seen.version = version;
    else if (seen.version !== version) throw new LibraryMoved();
  };

  return {
    changes: async (apiKey, userId, since) => {
      if (!ZOTERO_USER.test(userId))
        throw new ProviderError('malformed', 'Zotero named the account oddly.');
      const prefix = `/users/${userId}`;
      for (let attempt = 0; ; attempt += 1) {
        const seen = { version: null as number | null };
        try {
          const collections = await pages<ZoteroCollection>(
            apiKey,
            `${prefix}/collections?since=${since}&format=json`,
            seen,
            MAX_OBJECTS,
          );
          const items = await pages<ZoteroItem>(
            apiKey,
            `${prefix}/items?since=${since}&format=json&includeTrashed=1`,
            seen,
            MAX_OBJECTS - collections.objects.length,
          );
          const answer = await http(`${API}${prefix}/deleted?since=${since}`, {
            headers: headers(apiKey),
          });
          note(seen, answer.headers);
          const deleted = jsonOf<{ collections?: unknown; items?: unknown }>(
            'zotero',
            answer.buffer,
          );
          const keys = (value: unknown) =>
            Array.isArray(value)
              ? value.filter(
                  (key): key is string =>
                    typeof key === 'string' && ZOTERO_KEY.test(key),
                )
              : [];
          const truncated = collections.truncated || items.truncated;
          return {
            version: seen.version ?? since,
            collections: collections.objects.filter((c) =>
              ZOTERO_KEY.test(c?.key),
            ),
            items: items.objects.filter((i) => ZOTERO_KEY.test(i?.key)),
            deleted: {
              collections: keys(deleted.collections),
              items: keys(deleted.items),
            },
            truncated,
          };
        } catch (error) {
          if (error instanceof LibraryMoved && attempt < 3) continue;
          if (error instanceof LibraryMoved)
            throw new ProviderError(
              'provider_down',
              'Your Zotero library kept changing while Axya read it. Sync again in a minute.',
            );
          throw error;
        }
      }
    },
    file: async (apiKey, userId, attachment, maxBytes) => {
      if (!ZOTERO_USER.test(userId) || !ZOTERO_KEY.test(attachment))
        throw new ProviderError('malformed', 'Zotero named a file oddly.');
      const { buffer } = await http(
        `${API}/users/${userId}/items/${attachment}/file`,
        {
          headers: headers(apiKey),
          maxBytes,
          timeoutMs: 120_000,
        },
      );
      return buffer;
    },
  };
}

export function zoteroAdapter(
  http: Http,
  credentials: { clientId: string; clientSecret: string },
  sign: { nonce?: () => string; now?: () => number } = {},
): ProviderAdapter {
  const signed = (input: {
    url: string;
    token?: string;
    tokenSecret?: string;
    callback?: string;
    verifier?: string;
  }) =>
    oauth1Header({
      method: 'POST',
      clientKey: credentials.clientId,
      clientSecret: credentials.clientSecret,
      nonce: sign.nonce?.(),
      timestamp: sign.now ? Math.floor(sign.now() / 1000) : undefined,
      ...input,
    });
  const refused = () =>
    new ProviderError(
      'refused',
      'Zotero did not accept the sign-in. Connect again.',
    );

  return {
    id: 'zotero',
    authorizeUrl: () => {
      throw new Error('Zotero begins with a request token.');
    },
    begin: async ({ redirectUri }) => {
      const url = `${SITE}/oauth/request`;
      const { buffer } = await http(url, {
        method: 'POST',
        headers: { Authorization: signed({ url, callback: redirectUri }) },
        body: '',
      });
      const answer = formOf(buffer);
      const token = answer.oauth_token;
      const secret = answer.oauth_token_secret;
      if (!token || !secret || !REQUEST_TOKEN.test(token)) throw refused();
      return {
        authorizeUrl: `${SITE}/oauth/authorize?${new URLSearchParams({ oauth_token: token, ...PERMISSIONS })}`,
        handle: token,
        secret,
      };
    },
    exchange: async ({ code, verifier, handle }): Promise<TokenSet> => {
      if (!handle || !code) throw refused();
      const url = `${SITE}/oauth/access`;
      const { buffer } = await http(url, {
        method: 'POST',
        headers: {
          Authorization: signed({
            url,
            token: handle,
            tokenSecret: verifier,
            verifier: code,
          }),
        },
        body: '',
      });
      // Zotero's access token and its secret are the same API key.
      const key = formOf(buffer).oauth_token_secret;
      if (!key) throw refused();
      return {
        accessToken: key,
        refreshToken: null,
        expiresIn: null,
        refreshExpiresIn: null,
      };
    },
    refresh: () => Promise.reject(refused()),
    revoke: async ({ accessToken }) => {
      await http(`${API}/keys/${encodeURIComponent(accessToken)}`, {
        method: 'DELETE',
        headers: headers(accessToken),
        body: '',
      });
    },
    account: async (apiKey) => {
      const about = jsonOf<{
        userID?: number | string;
        username?: string;
        displayName?: string;
        access?: { user?: { library?: boolean } };
      }>(
        'zotero',
        (
          await http(`${API}/keys/${encodeURIComponent(apiKey)}`, {
            headers: headers(apiKey),
          })
        ).buffer,
      );
      const id = String(about.userID ?? '');
      if (!ZOTERO_USER.test(id))
        throw new ProviderError('malformed', 'Zotero did not say who this is.');
      if (about.access?.user && about.access.user.library === false)
        throw new ProviderError(
          'refused',
          'That Zotero key cannot read your library. Connect again and allow access to it.',
        );
      return {
        id,
        label: about.username || about.displayName || `Zotero user ${id}`,
      };
    },
    places: () => Promise.resolve([]),
    list: () =>
      Promise.reject(
        new ProviderError('refused', 'Zotero is synced into your library.'),
      ),
    download: () =>
      Promise.reject(
        new ProviderError('refused', 'Zotero is synced into your library.'),
      ),
  };
}
