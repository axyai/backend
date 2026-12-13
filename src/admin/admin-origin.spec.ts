import { isAdminOrigin } from './admin-origin';
import { checkConfig } from './config-check';

describe('which browser origins may call the operators’ routes', () => {
  const production = {
    NODE_ENV: 'production',
    DOMAIN_NAME: 'axya.org',
  } as NodeJS.ProcessEnv;
  const development = {
    NODE_ENV: 'development',
    DOMAIN_NAME: 'axya.org',
  } as NodeJS.ProcessEnv;

  it('allows the admin host, and no other host of the site', () => {
    expect(isAdminOrigin('https://admin.axya.org', production)).toBe(true);
    expect(isAdminOrigin('https://axya.org', production)).toBe(false);
    expect(isAdminOrigin('https://api.axya.org', production)).toBe(false);
    expect(isAdminOrigin('http://admin.axya.org', production)).toBe(false);
    expect(
      isAdminOrigin('https://admin.axya.org.evil.example', production),
    ).toBe(false);
  });

  it('allows localhost only outside production', () => {
    expect(isAdminOrigin('http://localhost:2340', development)).toBe(true);
    expect(isAdminOrigin('http://127.0.0.1:2340', development)).toBe(true);
    expect(isAdminOrigin('http://localhost:2340', production)).toBe(false);
  });

  it('lets a request without an Origin through to the guard, and refuses a malformed one', () => {
    expect(isAdminOrigin(undefined, production)).toBe(true);
    expect(isAdminOrigin('not a url', production)).toBe(false);
  });
});

describe('the configuration checklist', () => {
  it('reports names and whether they are set, never values', () => {
    const values: Record<string, string> = {
      DATABASE_URL: 'postgres://user:hunter2@db/axya',
      JWT_SECRET: 'a-very-secret-value',
      RESEND_FROM_EMAIL: 'Axya <hi@axya.org>',
    };
    const checks = checkConfig((name) => values[name], true);
    const text = JSON.stringify(checks);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('a-very-secret-value');
    expect(checks.find((c) => c.name === 'DATABASE_URL')).toMatchObject({
      set: true,
      problem: false,
    });
    expect(checks.find((c) => c.name === 'EMAIL_FROM')).toMatchObject({
      set: true,
    });
    expect(checks.find((c) => c.name === 'RESEND_API_KEY')).toMatchObject({
      set: false,
      need: 'required',
      problem: true,
    });
  });

  it('asks less of a development machine', () => {
    const checks = checkConfig(() => undefined, false);
    expect(checks.find((c) => c.name === 'RESEND_API_KEY')).toMatchObject({
      need: 'recommended',
      problem: false,
    });
    expect(checks.find((c) => c.name === 'JWT_SECRET')).toMatchObject({
      need: 'required',
      problem: true,
    });
  });
});
