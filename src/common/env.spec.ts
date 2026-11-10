import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { environmentProblem, loadEnvFiles } from './env';

describe('loadEnvFiles', () => {
  const saved = { ...process.env };
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'axya-env-'));
    for (const key of ['AXYA_T_A', 'AXYA_T_B', 'AXYA_T_C', 'AXYA_T_D']) {
      delete process.env[key];
    }
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it('lets the per-environment file win, and never lets an empty value hide a set one', () => {
    process.env.NODE_ENV = 'development';
    writeFileSync(
      join(directory, '.env.development'),
      'AXYA_T_A="from development"\nAXYA_T_B=""\n',
    );
    writeFileSync(
      join(directory, '.env'),
      'AXYA_T_A="from shared"\nAXYA_T_B="from shared"\nAXYA_T_C=""\n',
    );
    loadEnvFiles(directory);
    expect(process.env.AXYA_T_A).toBe('from development');
    expect(process.env.AXYA_T_B).toBe('from shared');
    expect(process.env.AXYA_T_C).toBeUndefined();
  });

  it('never replaces a variable the environment already set, and reads the file NODE_ENV names', () => {
    process.env.NODE_ENV = 'production';
    process.env.AXYA_T_A = 'from the platform';
    writeFileSync(
      join(directory, '.env.production'),
      'AXYA_T_A="from production"\nAXYA_T_D="only in production"\n',
    );
    writeFileSync(join(directory, '.env.development'), 'AXYA_T_D="wrong"\n');
    loadEnvFiles(directory);
    expect(process.env.AXYA_T_A).toBe('from the platform');
    expect(process.env.AXYA_T_D).toBe('only in production');
  });

  it('does nothing when no file exists', () => {
    expect(() => loadEnvFiles(directory)).not.toThrow();
  });
});

describe('the environment a server may start in', () => {
  it('is production, development, or test, spelt exactly: a value that only looks like production is refused', () => {
    for (const NODE_ENV of ['production', 'development', 'test'])
      expect(environmentProblem({ NODE_ENV })).toBeNull();
    for (const NODE_ENV of [
      'prod',
      'Production',
      'PRODUCTION',
      'staging',
      'production ',
    ])
      expect(environmentProblem({ NODE_ENV })).toMatch(/NODE_ENV is "/);
  });

  it('may be left out on a developer’s machine, where it means development, and never on the hosting platform', () => {
    expect(environmentProblem({})).toBeNull();
    expect(environmentProblem({ NODE_ENV: '' })).toBeNull();
    expect(
      environmentProblem({ RAILWAY_ENVIRONMENT_NAME: 'production' }),
    ).toMatch(/not set on the hosting platform/);
    expect(
      environmentProblem({
        RAILWAY_ENVIRONMENT_NAME: 'production',
        NODE_ENV: 'production',
      }),
    ).toBeNull();
  });
});
