/**
 * What every provider's adapter does, and the one way any of them reaches the network. An adapter turns a provider's API into the same few answers: where to send the browser, a code into tokens, a refresh, a revoke, who the account is, what is there to choose from, what a link holds now, and one file's bytes. Every request goes through `http`, which is common/access/public-https-fetch.ts (https only, public addresses only, redirects checked again, a size cap, a deadline) unless a test replaces it; a failure becomes a ProviderError with a kind and a sentence of our own, never the provider's text, which could carry a token. Read only: no adapter has a call that writes.
 */
import {
  fetchPublicHttps,
  PublicFetchError,
} from '../../common/access/public-https-fetch';
import type { LinkKind, ProviderId } from '../connection-providers';
import { PROVIDERS } from '../connection-providers';
import { failureOfStatus, ProviderError, type TokenSet } from '../oauth';

export interface HttpRequest {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  timeoutMs?: number;
}
export type Http = (
  url: string,
  request?: HttpRequest,
) => Promise<{
  buffer: Buffer;
  contentType: string;
  /** The answer's headers, lowercased, where a provider says something there (Zotero's library version). */
  headers?: Record<string, string>;
}>;

/** A JSON answer is at most this large; a file's own cap is passed by the caller. */
const JSON_MAX_BYTES = 8 * 1024 * 1024;

/** The guarded fetch as an adapter's `http`, with a provider's failure turned into one of ours. */
export function guardedHttp(provider: ProviderId): Http {
  const name = PROVIDERS[provider].name;
  return async (url, request = {}) => {
    try {
      const answer = await fetchPublicHttps(url, {
        maxBytes: request.maxBytes ?? JSON_MAX_BYTES,
        timeoutMs: request.timeoutMs ?? 30_000,
        headers: request.headers,
        ...(request.method && request.method !== 'GET'
          ? { method: request.method, body: request.body ?? '' }
          : {}),
      });
      return {
        buffer: answer.buffer,
        contentType: answer.contentType,
        headers: answer.headers,
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const status =
        error instanceof PublicFetchError ? error.status : undefined;
      const kind =
        error instanceof PublicFetchError && status === undefined
          ? /larger than the limit/.test(error.message)
            ? 'malformed'
            : 'unreachable'
          : failureOfStatus(status);
      throw new ProviderError(
        kind,
        kind === 'refused'
          ? `${name} refused the request.`
          : kind === 'rate_limited'
            ? `${name} is limiting requests. Try again in a few minutes.`
            : kind === 'provider_down'
              ? `${name} is having trouble. Try again in a few minutes.`
              : kind === 'malformed'
                ? `${name} sent more than Axya reads at once.`
                : `${name} could not be reached. Try again.`,
        status,
      );
    }
  };
}

/** The JSON a provider answered with, or a ProviderError when it is not JSON. */
export function jsonOf<T>(provider: ProviderId, buffer: Buffer): T {
  try {
    return JSON.parse(buffer.toString('utf8')) as T;
  } catch {
    throw new ProviderError(
      'malformed',
      `${PROVIDERS[provider].name} sent an answer Axya could not read.`,
    );
  }
}

/** A token endpoint's JSON as a TokenSet; refuses an answer without an access token (GitHub answers 200 with an `error` field). */
export function tokenSetOf(
  provider: ProviderId,
  body: Record<string, unknown>,
): TokenSet {
  const access = body.access_token;
  if (typeof access !== 'string' || !access)
    throw new ProviderError(
      'refused',
      `${PROVIDERS[provider].name} did not accept the sign-in. Connect again.`,
    );
  const seconds = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : null;
  return {
    accessToken: access,
    refreshToken:
      typeof body.refresh_token === 'string' && body.refresh_token
        ? body.refresh_token
        : null,
    expiresIn: seconds(body.expires_in),
    refreshExpiresIn: seconds(body.refresh_token_expires_in),
  };
}

export const form = (fields: Record<string, string>) =>
  new URLSearchParams(fields).toString();

export const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

/** A file at the provider, as a link's read lists it. */
export interface RemoteFile {
  /** The provider's own id for the file, stable across changes to it. */
  id: string;
  /** Its path within the link, as the person sees it. */
  path: string;
  size: number;
  /** The identity of its content now (a blob id, a rev, a checksum): a refresh reads the file again only when this changes. */
  revision: string;
  /** Set for a Google Doc, which is read as Markdown. */
  exportAs?: 'markdown';
}

/** Something to choose from in a picker: a repository, a folder to open or link, or a file. */
export interface PlaceEntry {
  id: string;
  kind: 'repository' | 'folder' | 'file';
  name: string;
  /** One short fact: a repository's default branch or "Private", nothing for a folder. */
  detail: string | null;
  size: number | null;
}

/** What a link points at. */
export type LinkTarget =
  | { kind: 'repository'; repository: string; branch: string; paths: string }
  | { kind: 'folder'; folder: string; name: string }
  | { kind: 'files'; files: Array<{ id: string; name: string }> };

export interface Listing {
  /** What was read, for a repository its commit; null where the provider has no such thing. */
  revision: string | null;
  files: RemoteFile[];
  /** The provider listed only part of it (a very large repository). */
  truncated: boolean;
}

export interface ProviderAdapter {
  id: ProviderId;
  /** Where the browser goes to approve. `pick` asks the provider to let the person choose files in the same round trip, where it can (Google's picker). */
  authorizeUrl(input: {
    state: string;
    challenge: string;
    redirectUri: string;
    pick: boolean;
  }): string;
  /** OAuth 1.0a (Zotero): asks the provider for a request token before the browser goes, and answers with where it goes, the request token the provider carries back in place of a state value, and the secret to keep with it until the exchange. A provider with this has no PKCE. */
  begin?(input: { redirectUri: string }): Promise<{
    authorizeUrl: string;
    handle: string;
    secret: string;
  }>;
  /** `code` is the provider's code (OAuth 2.0) or verifier (OAuth 1.0a); `verifier` is the PKCE verifier, or for OAuth 1.0a the request token's secret kept since `begin`, with `handle` the request token itself. */
  exchange(input: {
    code: string;
    verifier: string;
    redirectUri: string;
    handle?: string;
  }): Promise<TokenSet>;
  refresh(refreshToken: string): Promise<TokenSet>;
  /** Ends Axya's access at the provider. */
  revoke(tokens: {
    accessToken: string;
    refreshToken: string | null;
  }): Promise<void>;
  account(accessToken: string): Promise<{ id: string; label: string }>;
  /** Where the person changes what Axya can see at the provider, when the provider has such a page. */
  manageUrl?(accessToken: string): Promise<string | null>;
  /** What is there to choose from: the repositories, or a folder's entries (`parent` null for the top). */
  places(
    accessToken: string,
    kind: LinkKind,
    parent: string | null,
  ): Promise<PlaceEntry[]>;
  branches?(
    accessToken: string,
    repository: string,
  ): Promise<{ branches: string[]; main: string }>;
  /** Everything a link holds now, unfiltered by kind: the service decides what is read. */
  list(accessToken: string, target: LinkTarget): Promise<Listing>;
  download(
    accessToken: string,
    target: LinkTarget,
    file: RemoteFile,
    maxBytes: number,
  ): Promise<Buffer>;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
