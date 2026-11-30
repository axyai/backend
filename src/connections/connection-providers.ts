/**
 * The places a person can connect, in one table: GitHub, Google Drive, Dropbox, OneDrive, Zotero, and the test source that exists only outside production. Each says what it is called, what a link to it can be (a repository at a branch, a folder, or chosen files), what Axya can see there in one line, and which settings make it work. Zotero links nothing to a chat or a project: it is synced into the person's papers library (zotero/zotero-sync.service.ts), so it has no kinds. Nothing here calls a provider; the adapters in providers/ do, and connections.service.ts decides which of them exist on this server.
 */

export const PROVIDER_IDS = [
  'github',
  'drive',
  'dropbox',
  'onedrive',
  'zotero',
  'test',
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** What a link can point at: a repository at a branch with a path filter, a folder with everything under it, or files chosen one by one. */
export type LinkKind = 'repository' | 'folder' | 'files';

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  /** What a link to it can be, the first being what its picker opens on; none for a provider synced into the library. */
  kinds: readonly LinkKind[];
  /** Synced into the person's papers library rather than linked to a chat or a project (Zotero). */
  library: boolean;
  /** Files are chosen in the provider's own window during the round trip (Google's picker), so every pick is a round trip and there is nothing to browse here. */
  picksAtProvider: boolean;
  /** What Axya can see once connected, in one short line. */
  sees: string;
  /** The settings that hold its client id and secret; empty for the test source, which needs none. */
  env: readonly [string, string] | readonly [];
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  github: {
    id: 'github',
    name: 'GitHub',
    kinds: ['repository'],
    picksAtProvider: false,
    library: false,
    sees: 'Reads the repositories you choose on GitHub',
    env: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  },
  drive: {
    id: 'drive',
    name: 'Google Drive',
    kinds: ['files'],
    picksAtProvider: true,
    library: false,
    sees: 'Reads only the files you pick',
    env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  },
  dropbox: {
    id: 'dropbox',
    name: 'Dropbox',
    kinds: ['folder', 'files'],
    picksAtProvider: false,
    library: false,
    sees: 'Reads your files and folders',
    env: ['DROPBOX_CLIENT_ID', 'DROPBOX_CLIENT_SECRET'],
  },
  onedrive: {
    id: 'onedrive',
    name: 'OneDrive',
    kinds: ['folder', 'files'],
    picksAtProvider: false,
    library: false,
    sees: 'Reads your files and folders',
    env: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
  },
  zotero: {
    id: 'zotero',
    name: 'Zotero',
    kinds: [],
    picksAtProvider: false,
    library: true,
    sees: 'Brings your Zotero library into your papers',
    env: ['ZOTERO_CLIENT_KEY', 'ZOTERO_CLIENT_SECRET'],
  },
  test: {
    id: 'test',
    name: 'Test source',
    kinds: ['repository', 'folder', 'files'],
    picksAtProvider: false,
    library: false,
    sees: 'A scripted repository and folder',
    env: [],
  },
};

export function isProviderId(value: unknown): value is ProviderId {
  return (
    typeof value === 'string' &&
    (PROVIDER_IDS as readonly string[]).includes(value)
  );
}

/** The client id and secret a provider is configured with on this server; null when either is missing. */
export function providerCredentials(
  id: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
): { clientId: string; clientSecret: string } | null {
  const names = PROVIDERS[id].env;
  if (names.length === 0) return null;
  const clientId = (env[names[0]] ?? '').trim();
  const clientSecret = (env[names[1]] ?? '').trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** The test source exists everywhere but production, whatever else is set. */
export function testSourceExists(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.NODE_ENV !== 'production';
}

/** The providers this server offers, in the order they are shown: the real ones always (configured or not, so the page can say which is not), and the test source outside production only. */
export function offeredProviders(
  env: NodeJS.ProcessEnv = process.env,
): ProviderId[] {
  return PROVIDER_IDS.filter((id) => id !== 'test' || testSourceExists(env));
}

/** Whether a provider can be connected on this server now. */
export function providerConfigured(
  id: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return id === 'test'
    ? testSourceExists(env)
    : providerCredentials(id, env) !== null;
}
