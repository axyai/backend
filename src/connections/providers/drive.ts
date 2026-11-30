/**
 * Google Drive, with the one scope a small company gets without a security assessment: `drive.file`, which Google classes as non-sensitive and which reaches only the files a person picks for this app. The files are picked in Google's own picker during the round trip (`trigger_onepick`), so nothing of Google's runs in Axya's pages and no token goes to a browser: Google sends the browser back with a code and the ids of the picked files, and the server reads those. Every pick is therefore a round trip, and Axya cannot list a Drive. A picked folder gives no access to what is in it under this scope, so files are picked, not folders. A Google Doc is read as Markdown; Sheets and Slides are not read.
 */
import { ProviderError, type TokenSet } from '../oauth';
import {
  bearer,
  form,
  FORM,
  jsonOf,
  tokenSetOf,
  type Http,
  type Listing,
  type ProviderAdapter,
  type RemoteFile,
} from './provider';

const API = 'https://www.googleapis.com/drive/v3';
const TOKEN = 'https://oauth2.googleapis.com/token';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** A Drive file id: letters, digits, dashes, and underscores. */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const GOOGLE_DOC = 'application/vnd.google-apps.document';

/** The extension a file without one gets from its type, so it is read as what it is. */
const EXTENSION: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'text/x-tex': '.tex',
  'application/x-tex': '.tex',
  'application/x-latex': '.tex',
  'text/plain': '.txt',
  'text/x-python': '.py',
};

interface DriveFile {
  id?: string;
  name?: string;
  mimeType?: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  trashed?: boolean;
}

export function driveAdapter(
  http: Http,
  credentials: { clientId: string; clientSecret: string },
): ProviderAdapter {
  const tokens = async (fields: Record<string, string>): Promise<TokenSet> => {
    const { buffer } = await http(TOKEN, {
      method: 'POST',
      headers: FORM,
      body: form({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        ...fields,
      }),
    });
    return tokenSetOf('drive', jsonOf('drive', buffer));
  };
  const api = async <T>(token: string, path: string): Promise<T> =>
    jsonOf<T>(
      'drive',
      (await http(`${API}${path}`, { headers: bearer(token) })).buffer,
    );

  return {
    id: 'drive',
    authorizeUrl: ({ state, challenge, redirectUri, pick }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${form({
        client_id: credentials.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: DRIVE_SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(pick ? { trigger_onepick: 'true', allow_multiple: 'true' } : {}),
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
    // Revoking the refresh token ends the grant and every access token made from it.
    revoke: async ({ accessToken, refreshToken }) => {
      await http('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: FORM,
        body: form({ token: refreshToken ?? accessToken }),
      });
    },
    account: async (token) => {
      const about = await api<{
        user?: { emailAddress?: string; permissionId?: string };
      }>(token, '/about?fields=user(emailAddress,permissionId)');
      const label = about.user?.emailAddress;
      if (!label)
        throw new ProviderError('malformed', 'Google did not say who this is.');
      return { id: about.user?.permissionId ?? label, label };
    },
    places: () => Promise.resolve([]),
    list: async (token, target): Promise<Listing> => {
      if (target.kind !== 'files')
        throw new ProviderError(
          'refused',
          'Google Drive files are picked one by one.',
        );
      const files: RemoteFile[] = [];
      for (const picked of target.files) {
        if (!DRIVE_ID.test(picked.id)) continue;
        let file: DriveFile;
        try {
          file = await api<DriveFile>(
            token,
            `/files/${picked.id}?fields=id,name,mimeType,size,md5Checksum,modifiedTime,trashed&supportsAllDrives=true`,
          );
        } catch (error) {
          // A file deleted or unshared since it was picked is gone from the link, not a failure of the read.
          if (error instanceof ProviderError && error.status === 404) continue;
          throw error;
        }
        if (!file.id || !file.name || file.trashed) continue;
        const doc = file.mimeType === GOOGLE_DOC;
        const named = /\.[A-Za-z0-9]{1,8}$/.test(file.name);
        files.push({
          id: file.id,
          path: doc
            ? `${file.name}.md`
            : named
              ? file.name
              : `${file.name}${EXTENSION[file.mimeType ?? ''] ?? ''}`,
          size: Number(file.size) || 0,
          revision: file.md5Checksum ?? file.modifiedTime ?? 'unknown',
          ...(doc ? { exportAs: 'markdown' as const } : {}),
        });
      }
      return { revision: null, truncated: false, files };
    },
    download: async (token, _target, file, maxBytes) => {
      if (!DRIVE_ID.test(file.id))
        throw new ProviderError('malformed', 'Google named a file oddly.');
      const { buffer } = await http(
        file.exportAs
          ? `${API}/files/${file.id}/export?mimeType=text%2Fmarkdown`
          : `${API}/files/${file.id}?alt=media&supportsAllDrives=true`,
        { headers: bearer(token), maxBytes, timeoutMs: 120_000 },
      );
      return buffer;
    },
  };
}
