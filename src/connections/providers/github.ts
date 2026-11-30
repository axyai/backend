/**
 * GitHub, through a GitHub App's user access tokens. The app asks for two repository permissions, Contents and Metadata, both read only, and the person chooses on GitHub which repositories it is installed on; a token then reaches only those, and expires after eight hours with a refresh token good for six months. An OAuth app is not used because its only scope for private repositories, `repo`, is read and write over all of them. PKCE with S256 on every round trip. Reading goes through the git data API: a branch's commit, its tree in one request, and each file as a blob.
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
  type LinkTarget,
  type Listing,
  type PlaceEntry,
  type ProviderAdapter,
  type RemoteFile,
} from './provider';

const API = 'https://api.github.com';
const TOKEN = 'https://github.com/login/oauth/access_token';
const VERSION = { 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Axya' };
/** A repository's full name: an owner and a name, in the characters GitHub allows, neither of them a dot or two (which an address would read as a folder above). */
export const REPOSITORY =
  /^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
/** At most this many pages of 100 are read from any list. */
const MAX_PAGES = 5;

interface Installation {
  id: number;
  app_slug?: string;
}
interface Repository {
  full_name: string;
  private?: boolean;
  default_branch?: string;
}
interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

export function githubAdapter(
  http: Http,
  credentials: { clientId: string; clientSecret: string },
  /** The app's name in its GitHub address (github.com/apps/<slug>), for the page where the person chooses repositories. */
  slug: string | null,
): ProviderAdapter {
  const api = async <T>(token: string, path: string): Promise<T> => {
    const { buffer } = await http(`${API}${path}`, {
      headers: {
        ...bearer(token),
        ...VERSION,
        Accept: 'application/vnd.github+json',
      },
    });
    return jsonOf<T>('github', buffer);
  };
  const tokens = async (fields: Record<string, string>): Promise<TokenSet> => {
    const { buffer } = await http(TOKEN, {
      method: 'POST',
      headers: { ...FORM, Accept: 'application/json', ...VERSION },
      body: form({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        ...fields,
      }),
    });
    return tokenSetOf('github', jsonOf('github', buffer));
  };
  const repo = (target: LinkTarget) => {
    if (target.kind !== 'repository' || !REPOSITORY.test(target.repository))
      throw new ProviderError('refused', 'That is not a GitHub repository.');
    return target.repository;
  };
  const installations = async (token: string) =>
    (
      await api<{ installations?: Installation[] }>(
        token,
        '/user/installations?per_page=100',
      )
    ).installations ?? [];

  return {
    id: 'github',
    authorizeUrl: ({ state, challenge, redirectUri }) =>
      `https://github.com/login/oauth/authorize?${form({
        client_id: credentials.clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
    exchange: ({ code, verifier, redirectUri }) =>
      tokens({ code, code_verifier: verifier, redirect_uri: redirectUri }),
    refresh: (refreshToken) =>
      tokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    // Deleting the grant ends every token the app holds for the person, and takes the app off their list of authorized apps.
    revoke: async ({ accessToken }) => {
      await http(`${API}/applications/${credentials.clientId}/grant`, {
        method: 'DELETE',
        headers: {
          Authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          ...VERSION,
        },
        body: JSON.stringify({ access_token: accessToken }),
      });
    },
    account: async (token) => {
      const user = await api<{ id?: number; login?: string }>(token, '/user');
      if (!user.id || !user.login)
        throw new ProviderError('malformed', 'GitHub did not say who this is.');
      return { id: String(user.id), label: user.login };
    },
    manageUrl: async (token) => {
      const name =
        slug ?? (await installations(token)).find((i) => i.app_slug)?.app_slug;
      return name
        ? `https://github.com/apps/${encodeURIComponent(name)}/installations/new`
        : null;
    },
    places: async (token, kind: LinkKind) => {
      if (kind !== 'repository') return [];
      const out: PlaceEntry[] = [];
      for (const installation of await installations(token))
        for (let page = 1; page <= MAX_PAGES; page++) {
          const batch =
            (
              await api<{ repositories?: Repository[] }>(
                token,
                `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
              )
            ).repositories ?? [];
          for (const entry of batch)
            if (REPOSITORY.test(entry.full_name))
              out.push({
                id: entry.full_name,
                kind: 'repository',
                name: entry.full_name,
                detail: entry.private ? 'Private' : null,
                size: null,
              });
          if (batch.length < 100) break;
        }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    branches: async (token, repository) => {
      const name = repo({
        kind: 'repository',
        repository,
        branch: '',
        paths: '',
      });
      const [about, list] = await Promise.all([
        api<Repository>(token, `/repos/${name}`),
        api<Array<{ name: string }>>(
          token,
          `/repos/${name}/branches?per_page=100`,
        ),
      ]);
      const main = about.default_branch ?? list[0]?.name ?? 'main';
      const names = list.map((branch) => branch.name);
      return {
        branches: names.includes(main) ? names : [main, ...names],
        main,
      };
    },
    list: async (token, target): Promise<Listing> => {
      const name = repo(target);
      const branch = (target as { branch: string }).branch;
      const head = await api<{ commit?: { sha?: string } }>(
        token,
        `/repos/${name}/branches/${encodeURIComponent(branch)}`,
      );
      const commit = head.commit?.sha;
      if (!commit)
        throw new ProviderError('refused', 'That branch is not on GitHub.');
      const tree = await api<{ tree?: TreeEntry[]; truncated?: boolean }>(
        token,
        `/repos/${name}/git/trees/${commit}?recursive=1`,
      );
      return {
        revision: commit,
        truncated: Boolean(tree.truncated),
        files: (tree.tree ?? [])
          .filter((entry) => entry.type === 'blob')
          .map((entry) => ({
            id: entry.path,
            path: entry.path,
            size: entry.size ?? 0,
            revision: entry.sha,
          })),
      };
    },
    download: async (token, target, file: RemoteFile, maxBytes) => {
      if (!/^[0-9a-f]{40,64}$/.test(file.revision))
        throw new ProviderError('malformed', 'GitHub named a file oddly.');
      const { buffer } = await http(
        `${API}/repos/${repo(target)}/git/blobs/${file.revision}`,
        {
          headers: {
            ...bearer(token),
            ...VERSION,
            Accept: 'application/vnd.github.raw+json',
          },
          maxBytes,
          timeoutMs: 120_000,
        },
      );
      return buffer;
    },
  };
}
