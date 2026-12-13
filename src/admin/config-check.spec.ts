import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { CONFIG_ITEMS, UNLISTED_SETTINGS, checkConfig } from './config-check';

/** Every source file of the server, tests and test helpers left out. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !/\.(spec|testing-spec)\.ts$/.test(name)
      ? [path]
      : [];
  });
}

/** The settings a file reads from the environment, by the ways the server reads them: `process.env.X`, `env.X`, `config.get('X')`, a reader handed the environment (`read('X')`), a provider's `env: ['X', 'Y']`, and a name built from a provider (`<PROVIDER>_PREMIUM_CHAT_MODEL`). Comments are left out, so a name only mentioned is not counted. */
function settingsIn(text: string): string[] {
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const found = new Set<string>();
  const add = (pattern: RegExp) => {
    for (const match of code.matchAll(pattern)) found.add(match[1]);
  };
  add(/process\.env\.([A-Z][A-Z0-9_]+)/g);
  add(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g);
  add(/\benv\.([A-Z][A-Z0-9_]{2,})/g);
  add(/\.get(?:<[^>]*>)?\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g);
  // A small reader handed the environment: `get('X')`, `read('X')`, `number('X')`.
  add(/\b(?:get|read|number)\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g);
  for (const list of code.matchAll(/\benv:\s*\[([^\]]*)\]/g))
    for (const name of list[1].matchAll(/['"]([A-Z][A-Z0-9_]+)['"]/g))
      found.add(name[1]);
  if (/`\$\{[^}]*toUpperCase\(\)\}_PREMIUM_CHAT_MODEL`/.test(code))
    for (const provider of ['ANTHROPIC', 'OPENROUTER', 'OPENAI', 'GEMINI'])
      found.add(`${provider}_PREMIUM_CHAT_MODEL`);
  return [...found];
}

describe('the configuration checklist covers every setting', () => {
  it('lists every setting the server reads, by name, or says why it does not', () => {
    const listed = new Set([
      ...CONFIG_ITEMS.flatMap((item) => [
        item.name,
        ...(item.alternatives ?? []),
      ]),
      ...UNLISTED_SETTINGS,
    ]);
    const read = new Map<string, string>();
    const root = join(__dirname, '..');
    for (const file of sources(root))
      for (const name of settingsIn(readFileSync(file, 'utf8')))
        if (!read.has(name)) read.set(name, file.slice(root.length + 1));
    // The scan finds what it should: a setting read each way.
    for (const name of [
      'DATABASE_URL',
      'GITHUB_CLIENT_ID',
      'RECORDING_PIECE_SECONDS',
      'OPENAI_PREMIUM_CHAT_MODEL',
      'SHEERID_PROGRAM_ID',
      'RAILWAY_GIT_BRANCH',
      'FUSION_DRAFT_IDLE_MS',
    ])
      expect(read.has(name)).toBe(true);
    const missing = [...read]
      .filter(([name]) => !listed.has(name))
      .map(([name, file]) => `${name} (${file})`);
    expect(missing).toEqual([]);
  });

  it('lists each setting once, and never a value', () => {
    const names = CONFIG_ITEMS.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    const checks = checkConfig(
      (name) =>
        name === 'SHEERID_ACCESS_TOKEN' ? 'sheerid-secret' : undefined,
      true,
    );
    expect(JSON.stringify(checks)).not.toContain('sheerid-secret');
    expect(
      checks.find((check) => check.name === 'SHEERID_ACCESS_TOKEN'),
    ).toMatchObject({ set: true, group: 'Students' });
  });
});
