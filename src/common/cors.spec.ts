import { isAllowedOrigin } from './cors';
import { siteUrls } from './site';

describe('isAllowedOrigin', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('allows the site, its subdomains, and the pre-rename domain over https in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DOMAIN_NAME;
    for (const origin of [
      'https://axya.org',
      'https://www.axya.org',
      'https://admin.axya.org',
      'https://axeom.org',
    ]) {
      expect(isAllowedOrigin(origin)).toBe(true);
    }
  });

  it('refuses other sites, look-alikes, plain http, and localhost in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DOMAIN_NAME;
    for (const origin of [
      'https://evil.example',
      'https://axya.org.evil.example',
      'https://notaxya.org',
      'http://axya.org',
      'http://localhost:2340',
      'not a url',
    ]) {
      expect(isAllowedOrigin(origin)).toBe(false);
    }
  });

  it('allows localhost over http outside production, and still refuses other sites', () => {
    process.env.NODE_ENV = 'development';
    expect(isAllowedOrigin('http://localhost:2340')).toBe(true);
    expect(isAllowedOrigin('http://admin.localhost:2340')).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:2340')).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
  });

  it('lets requests without an Origin header through', () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
  });

  it('follows DOMAIN_NAME', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_NAME = 'dev.axya.org';
    expect(isAllowedOrigin('https://dev.axya.org')).toBe(true);
    expect(isAllowedOrigin('https://api.dev.axya.org')).toBe(true);
    expect(isAllowedOrigin('https://axya.org')).toBe(false);
  });
});

describe('siteUrls', () => {
  it('derives every host from DOMAIN_NAME and defaults to axya.org', () => {
    const urls = siteUrls({ NODE_ENV: 'production' });
    expect(urls).toMatchObject({
      domain: 'axya.org',
      frontend: 'https://axya.org',
      api: 'https://api.axya.org',
      admin: 'https://admin.axya.org',
      ai: 'https://ai.axya.org',
      compiler: 'https://compile.texer.org',
    });
  });

  it('uses the local dev server for the site outside production, and honors the overrides', () => {
    expect(siteUrls({ NODE_ENV: 'development' }).frontend).toBe(
      'http://localhost:2340',
    );
    const urls = siteUrls({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://preview.axya.org/',
      PYTHON_SERVER_URL: 'localhost:8000',
      TEXER_COMPILER_URL: 'http://compiler.internal:3500',
    });
    expect(urls.frontend).toBe('https://preview.axya.org');
    expect(urls.ai).toBe('http://localhost:8000');
    expect(urls.compiler).toBe('http://compiler.internal:3500');
  });
});
