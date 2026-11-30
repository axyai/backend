/**
 * Dropbox, with scoped access and three read-only scopes: who the account is, the names of files and folders, and the content of files. The app asks for no write scope, so its tokens cannot change anything. PKCE with S256, offline access so a refresh token comes back, and short-lived access tokens. Dropbox's Chooser is not used: its links last four hours, so a linked folder could never be read again.
 */
import type { LinkKind } from '../connection-providers';
import { ProviderError, type TokenSet } from '../oauth';
import {
  bearer,
  form,
  FORM,
  jsonOf,
  tokenSetOf,
  type Http,
  type Listing,
  type PlaceEntry,
  type ProviderAdapter,
  type RemoteFile,
} from './provider';

const API = 'https://api.dropboxapi.com';
export const DROPBOX_SCOPES =
  'account_info.read files.metadata.read files.content.read';
/** A Dropbox id for a file or a folder. */
export const DROPBOX_ID = /^id:[A-Za-z0-9_-]{6,200}$/;
/** A recursive listing stops after this many entries, and says it was cut. */
const MAX_ENTRIES = 5_000;

interface Entry {
  '.tag'?: string;
  id?: string;
  name?: string;
  path_display?: string;
  size?: number;
  rev?: string;
  content_hash?: string;
}
interface Page {
  entries?: Entry[];
  cursor?: string;
  has_more?: boolean;
}

export function dropboxAdapter(
  http: Http,
  credentials: { clientId: string; clientSecret: string },
): ProviderAdapter {
  const tokens = async (fields: Record<string, string>): Promise<TokenSet> => {
    const { buffer } = await http(`${API}/oauth2/token`, {
      method: 'POST',
      headers: FORM,
      body: form({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        ...fields,
      }),
    });
    return tokenSetOf('dropbox', jsonOf('dropbox', buffer));
  };
  const rpc = async <T>(token: string, path: string, args: unknown) =>
    jsonOf<T>(
      'dropbox',
      (
        await http(`${API}/2${path}`, {
          method: 'POST',
          headers: { ...bearer(token), 'Content-Type': 'application/json' },
          body: JSON.stringify(args),
        })
      ).buffer,
    );
  const pages = async (
    token: string,
    path: string,
    recursive: boolean,
  ): Promise<{ entries: Entry[]; truncated: boolean }> => {
    let page = await rpc<Page>(token, '/files/list_folder', {
      path,
      recursive,
      limit: 1_000,
    });
    const entries = [...(page.entries ?? [])];
    while (page.has_more && page.cursor && entries.length < MAX_ENTRIES) {
      page = await rpc<Page>(token, '/files/list_folder/continue', {
        cursor: page.cursor,
      });
      entries.push(...(page.entries ?? []));
    }
    return { entries, truncated: Boolean(page.has_more) };
  };
  const fileOf = (entry: Entry, path: string): RemoteFile | null =>
    entry['.tag'] === 'file' && entry.id && DROPBOX_ID.test(entry.id)
      ? {
          id: entry.id,
          path,
          size: entry.size ?? 0,
          revision: entry.rev ?? entry.content_hash ?? 'unknown',
        }
      : null;

  return {
    id: 'dropbox',
    authorizeUrl: ({ state, challenge, redirectUri }) =>
      `https://www.dropbox.com/oauth2/authorize?${form({
        client_id: credentials.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        token_access_type: 'offline',
        scope: DROPBOX_SCOPES,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
    exchange: ({ code, verifier, redirectUri }) =>
      tokens({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      }),
    refresh: (refreshToken) =>
      tokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    // Revoking the access token ends the whole grant, its refresh token with it.
    revoke: async ({ accessToken }) => {
      await rpc(accessToken, '/auth/token/revoke', null);
    },
    account: async (token) => {
      const account = await rpc<{ account_id?: string; email?: string }>(
        token,
        '/users/get_current_account',
        null,
      );
      if (!account.account_id || !account.email)
        throw new ProviderError(
          'malformed',
          'Dropbox did not say who this is.',
        );
      return { id: account.account_id, label: account.email };
    },
    places: async (token, _kind: LinkKind, parent) => {
      if (parent !== null && !DROPBOX_ID.test(parent))
        throw new ProviderError('refused', 'That is not a Dropbox folder.');
      const { entries } = await pages(token, parent ?? '', false);
      return entries
        .flatMap((entry): PlaceEntry[] =>
          entry.id && entry.name && DROPBOX_ID.test(entry.id)
            ? [
                {
                  id: entry.id,
                  kind: entry['.tag'] === 'folder' ? 'folder' : 'file',
                  name: entry.name,
                  detail: null,
                  size: entry['.tag'] === 'file' ? (entry.size ?? 0) : null,
                },
              ]
            : [],
        )
        .sort(
          (a, b) =>
            Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
            a.name.localeCompare(b.name),
        );
    },
    list: async (token, target): Promise<Listing> => {
      if (target.kind === 'folder') {
        if (!DROPBOX_ID.test(target.folder))
          throw new ProviderError('refused', 'That is not a Dropbox folder.');
        const root = await rpc<Entry>(token, '/files/get_metadata', {
          path: target.folder,
        });
        const prefix = `${root.path_display ?? ''}/`;
        const { entries, truncated } = await pages(token, target.folder, true);
        return {
          revision: null,
          truncated,
          files: entries.flatMap((entry) => {
            const full = entry.path_display ?? entry.name ?? '';
            const file = fileOf(
              entry,
              full.toLowerCase().startsWith(prefix.toLowerCase())
                ? full.slice(prefix.length)
                : (entry.name ?? full),
            );
            return file ? [file] : [];
          }),
        };
      }
      if (target.kind !== 'files')
        throw new ProviderError('refused', 'Dropbox links a folder or files.');
      const files: RemoteFile[] = [];
      for (const picked of target.files) {
        if (!DROPBOX_ID.test(picked.id)) continue;
        try {
          const entry = await rpc<Entry>(token, '/files/get_metadata', {
            path: picked.id,
          });
          const file = fileOf(entry, entry.name ?? picked.name);
          if (file) files.push(file);
        } catch (error) {
          // Dropbox answers 409 for a path that is gone: the file left the link, the read goes on.
          if (error instanceof ProviderError && error.status === 409) continue;
          throw error;
        }
      }
      return { revision: null, truncated: false, files };
    },
    download: async (token, _target, file, maxBytes) => {
      if (!DROPBOX_ID.test(file.id))
        throw new ProviderError('malformed', 'Dropbox named a file oddly.');
      const { buffer } = await http(
        'https://content.dropboxapi.com/2/files/download',
        {
          method: 'POST',
          headers: {
            ...bearer(token),
            'Dropbox-API-Arg': JSON.stringify({ path: file.id }),
            'Content-Type': 'application/octet-stream',
          },
          body: '',
          maxBytes,
          timeoutMs: 120_000,
        },
      );
      return buffer;
    },
  };
}
