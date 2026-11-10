/**
 * The AI service's address is one rule (common/site.ts: PYTHON_SERVER_URL when set, else ai.<domain>). A file that gives the setting its own fallback, or names a local port for the service, would send requests somewhere the rest of the backend does not, so this fails naming the file.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { siteUrls } from './site';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/spec\.ts$/.test(name) ? [path] : [];
  });
}

describe('the AI service address', () => {
  it('is PYTHON_SERVER_URL when set, and ai.<domain> otherwise', () => {
    expect(siteUrls({ DOMAIN_NAME: 'example.org' }).ai).toBe(
      'https://ai.example.org',
    );
    expect(siteUrls({ PYTHON_SERVER_URL: 'localhost:9000/' }).ai).toBe(
      'http://localhost:9000',
    );
  });

  it('has no second default anywhere in src', () => {
    const offenders = sources(SRC)
      .filter((path) => relative(SRC, path) !== join('common', 'site.ts'))
      .filter((path) => {
        const text = readFileSync(path, 'utf8');
        return (
          /localhost:8000/.test(text) ||
          /['"]PYTHON_SERVER_URL['"]\s*,\s*['"`]/.test(text)
        );
      })
      .map((path) => relative(SRC, path));
    expect(offenders).toEqual([]);
  });
});
