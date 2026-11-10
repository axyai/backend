/**
 * Where everything Axya runs, worked out from one setting: DOMAIN_NAME (axya.org when it is not set).
 *
 *   the site        https://<DOMAIN_NAME>
 *   the API         https://api.<DOMAIN_NAME>
 *   the admin       https://admin.<DOMAIN_NAME>
 *   the AI service  https://ai.<DOMAIN_NAME>
 *   the CDN         https://cdn.<DOMAIN_NAME>
 *
 * Three addresses can be overridden, for the cases the rule cannot cover: the site on a development machine (FRONTEND_URL), the AI service on a development machine or a private network (PYTHON_SERVER_URL), and the LaTeX compiler, which is TeXeR's and lives on TeXeR's domain (TEXER_COMPILER_URL).
 *
 * Read at call time, not import time: the env file is loaded after some modules are imported.
 */
export interface SiteUrls {
  /** The bare domain, lower-cased. */
  domain: string;
  /** No trailing slash on any of these. */
  frontend: string;
  api: string;
  admin: string;
  ai: string;
  cdn: string;
  compiler: string;
}

export const DEFAULT_DOMAIN = 'axya.org';

/** The domain the product had before it was renamed to Axya. Its hosts stay allowed as browser origins until axeom.org redirects to axya.org; remove it then. */
export const LEGACY_DOMAINS = ['axeom.org'];

/** TeXeR's compiler, which Axya uses with its own client key (TEXER_COMPILER_KEY) instead of running TeX itself. */
const TEXER_COMPILER = 'https://compile.texer.org';

const clean = (value: string | undefined): string => {
  let url = (value ?? '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, '');
};

export function siteDomain(env: NodeJS.ProcessEnv = process.env): string {
  return (
    (env.DOMAIN_NAME ?? '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '') || DEFAULT_DOMAIN
  );
}

export function siteUrls(env: NodeJS.ProcessEnv = process.env): SiteUrls {
  const domain = siteDomain(env);
  const on = (subdomain: string) => `https://${subdomain}.${domain}`;
  const production = env.NODE_ENV === 'production';
  return {
    domain,
    // Outside production the site is the local dev server unless FRONTEND_URL says otherwise, so links in logged mail open the copy being worked on.
    frontend:
      clean(env.FRONTEND_URL) ||
      (production ? `https://${domain}` : 'http://localhost:2340'),
    api: on('api'),
    admin: on('admin'),
    ai: clean(env.PYTHON_SERVER_URL) || on('ai'),
    cdn: on('cdn'),
    compiler: clean(env.TEXER_COMPILER_URL) || TEXER_COMPILER,
  };
}
