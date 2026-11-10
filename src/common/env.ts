import { parse } from 'dotenv';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * Loads the env files the way the project keeps them: the per-environment file first (.env.development or .env.production, chosen by NODE_ENV), then the shared .env. A variable already set in the environment always wins, as on the hosting platform. An empty value in a file counts as not set, so a template line such as DATABASE_URL="" never hides a value given elsewhere.
 */
export function loadEnvFiles(directory: string = process.cwd()): void {
  const environment = process.env.NODE_ENV || 'development';
  for (const name of [`.env.${environment}`, '.env']) {
    const path = resolve(directory, name);
    if (!existsSync(path)) continue;
    const values = parse(readFileSync(path));
    for (const [key, value] of Object.entries(values)) {
      if (value === '') continue;
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = value;
      }
    }
  }
}

/** The values NODE_ENV may have. */
export const ENVIRONMENTS = ['production', 'development', 'test'] as const;

/**
 * Why the server must not start with this environment, or null when it may. Every "only outside production" rule in the code asks whether NODE_ENV is exactly "production" (the local test model that answers without a key or a count, the test transcribers and the test source, tokens without a session, sign-in codes written to the log instead of mailed, http://localhost as an allowed origin), so a value that is misspelt ("prod", "Production") or missing would quietly run a live server with all of them on. A misspelt value is refused anywhere; a missing one is refused on the hosting platform (which sets RAILWAY_ variables), where nothing is a developer's machine. On a developer's machine a missing value still means development.
 */
export function environmentProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const value = env.NODE_ENV ?? '';
  if (value && !(ENVIRONMENTS as readonly string[]).includes(value))
    return `NODE_ENV is "${value}". It must be production, development, or test: anything but "production" runs with the development stand-ins on, so a value the server does not know is refused.`;
  if (!value && Object.keys(env).some((name) => name.startsWith('RAILWAY_')))
    return 'NODE_ENV is not set on the hosting platform. Set it to production (or, for a copy meant for testing, to development): without it the server would run with the development stand-ins on.';
  return null;
}
