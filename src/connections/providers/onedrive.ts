/**
 * OneDrive, through the Microsoft identity platform (the `common` endpoint, so a personal Microsoft account and a work or school account both sign in) and Microsoft Graph. Three delegated scopes, all read-only: `Files.Read` (the person's own files), `User.Read` (who the account is), and `offline_access` (a refresh token). PKCE with S256 alongside the client secret, as a confidential web app. Microsoft may rotate the refresh token on each refresh; the service keeps whichever comes back. A file's content is read through `/content`, which Graph answers with a redirect to a short-lived pre-authenticated address on another host: the guarded fetch follows it without the token. Items shared into the person's OneDrive from another drive, and OneNote notebooks, are left out: they live elsewhere and are not files Axya reads. Microsoft has no endpoint that ends one app's grant, so disconnecting forgets the tokens, which ends Axya's access; the consent stays listed in the person's Microsoft account until they remove it there.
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

const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
export const ONEDRIVE_SCOPES = 'offline_access User.Read Files.Read';
/** A drive item's id: letters and digits, with `!` in a personal account's ids. */
export const ONEDRIVE_ID = /^[A-Za-z0-9!._-]{1,200}$/;
/** A recursive listing stops after this many entries, and says it was cut; a folder's own listing in the picker after this many. */
const MAX_ENTRIES = 5_000;
const PICKER_ENTRIES = 1_000;
const SELECT =
  'id,name,size,file,folder,package,remoteItem,cTag,eTag,lastModifiedDateTime';

interface DriveItem {
  id?: string;
  name?: string;
  size?: number;
  file?: object;
  folder?: { childCount?: number };
  package?: object;
  remoteItem?: object;
  deleted?: object;
  cTag?: string;
  eTag?: string;
  lastModifiedDateTime?: string;
}
interface Page {
  value?: DriveItem[];
  '@odata.nextLink'?: string;
}

const item = (id: string) => `/me/drive/items/${encodeURIComponent(id)}`;

export function onedriveAdapter(
  http: Http,
  credentials: { clientId: string; clientSecret: string },
): ProviderAdapter {
  const tokens = async (fields: Record<string, string>): Promise<TokenSet> => {
    const { buffer } = await http(`${LOGIN}/token`, {
      method: 'POST',
      headers: FORM,
      body: form({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        scope: ONEDRIVE_SCOPES,
        ...fields,
      }),
    });
    return tokenSetOf('onedrive', jsonOf('onedrive', buffer));
  };
  const get = async <T>(token: string, url: string): Promise<T> =>
    jsonOf<T>('onedrive', (await http(url, { headers: bearer(token) })).buffer);
  /** A folder's children, page by page, up to `max`; a next page is followed only on Graph itself. */
  const children = async (
    token: string,
    folder: string | null,
    max: number,
  ): Promise<{ entries: DriveItem[]; truncated: boolean }> => {
    let url: string | undefined =
      `${GRAPH}${folder === null ? '/me/drive/root' : item(folder)}/children?$select=${SELECT}&$top=200`;
    const entries: DriveItem[] = [];
    while (url && entries.length < max) {
      const page: Page = await get<Page>(token, url);
      entries.push(...(page.value ?? []));
      const next = page['@odata.nextLink'];
      url = next && next.startsWith(`${GRAPH}/`) ? next : undefined;
    }
    return { entries: entries.slice(0, max), truncated: Boolean(url) };
  };
  const readable = (
    entry: DriveItem,
  ): entry is DriveItem & { id: string; name: string } =>
    Boolean(
      entry.id &&
      entry.name &&
      ONEDRIVE_ID.test(entry.id) &&
      !entry.remoteItem &&
      !entry.package &&
      !entry.deleted,
    );
  const fileOf = (entry: DriveItem, path: string): RemoteFile | null =>
    readable(entry) && entry.file
      ? {
          id: entry.id,
          path,
          size: entry.size ?? 0,
          revision:
            entry.cTag ?? entry.eTag ?? entry.lastModifiedDateTime ?? 'unknown',
        }
      : null;

  return {
    id: 'onedrive',
    authorizeUrl: ({ state, challenge, redirectUri }) =>
      `${LOGIN}/authorize?${form({
        client_id: credentials.clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: ONEDRIVE_SCOPES,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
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
    // Microsoft has no endpoint that ends one app's grant; forgetting the tokens ends Axya's access.
    revoke: () => Promise.resolve(),
    account: async (token) => {
      const me = await get<{
        id?: string;
        displayName?: string;
        mail?: string | null;
        userPrincipalName?: string;
      }>(token, `${GRAPH}/me?$select=id,displayName,mail,userPrincipalName`);
      const label = me.mail || me.userPrincipalName || me.displayName;
      if (!me.id || !label)
        throw new ProviderError(
          'malformed',
          'Microsoft did not say who this is.',
        );
      return { id: me.id, label };
    },
    places: async (token, _kind: LinkKind, parent) => {
      if (parent !== null && !ONEDRIVE_ID.test(parent))
        throw new ProviderError('refused', 'That is not a OneDrive folder.');
      const { entries } = await children(token, parent, PICKER_ENTRIES);
      return entries
        .flatMap((entry): PlaceEntry[] =>
          readable(entry) && (entry.folder || entry.file)
            ? [
                {
                  id: entry.id,
                  kind: entry.folder ? 'folder' : 'file',
                  name: entry.name,
                  detail: null,
                  size: entry.file ? (entry.size ?? 0) : null,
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
        if (!ONEDRIVE_ID.test(target.folder))
          throw new ProviderError('refused', 'That is not a OneDrive folder.');
        const root = await get<DriveItem>(
          token,
          `${GRAPH}${item(target.folder)}?$select=id,name,folder`,
        );
        if (!root.folder)
          throw new ProviderError('refused', 'That is not a OneDrive folder.');
        // Graph lists one folder at a time, so the folder is walked breadth first, under one cap for the whole walk.
        const files: RemoteFile[] = [];
        const queue: Array<{ id: string; prefix: string }> = [
          { id: target.folder, prefix: '' },
        ];
        let seen = 0;
        let truncated = false;
        while (queue.length) {
          const next = queue.shift()!;
          const page = await children(token, next.id, MAX_ENTRIES - seen);
          seen += page.entries.length;
          truncated ||= page.truncated;
          for (const entry of page.entries) {
            if (!readable(entry)) continue;
            const path = `${next.prefix}${entry.name}`;
            if (entry.folder) queue.push({ id: entry.id, prefix: `${path}/` });
            else {
              const file = fileOf(entry, path);
              if (file) files.push(file);
            }
          }
          if (seen >= MAX_ENTRIES) {
            truncated ||= queue.length > 0;
            break;
          }
        }
        return { revision: null, truncated, files };
      }
      if (target.kind !== 'files')
        throw new ProviderError('refused', 'OneDrive links a folder or files.');
      const files: RemoteFile[] = [];
      for (const picked of target.files) {
        if (!ONEDRIVE_ID.test(picked.id)) continue;
        try {
          const entry = await get<DriveItem>(
            token,
            `${GRAPH}${item(picked.id)}?$select=${SELECT}`,
          );
          const file = fileOf(entry, entry.name ?? picked.name);
          if (file) files.push(file);
        } catch (error) {
          // A file deleted or moved out of reach since it was chosen is gone from the link, not a failure of the read.
          if (error instanceof ProviderError && error.status === 404) continue;
          throw error;
        }
      }
      return { revision: null, truncated: false, files };
    },
    download: async (token, _target, file, maxBytes) => {
      if (!ONEDRIVE_ID.test(file.id))
        throw new ProviderError('malformed', 'OneDrive named a file oddly.');
      const { buffer } = await http(`${GRAPH}${item(file.id)}/content`, {
        headers: bearer(token),
        maxBytes,
        timeoutMs: 120_000,
      });
      return buffer;
    },
  };
}
