/**
 * The server's configuration as the panel's System page lists it: each setting by NAME ONLY, whether it is set, how much it matters, and what is missing without it. No value is ever read beyond "is it non-empty", and none leaves this file.
 */

export type ConfigNeed = 'required' | 'recommended' | 'optional';

export interface ConfigItem {
  name: string;
  group: string;
  need: ConfigNeed;
  /** What does not work while it is missing, in plain words. */
  without: string;
  /** Any one of these counts as set (a renamed setting still read under its old name). */
  alternatives?: string[];
  /** Matters only in production (outside it a default or a local stand-in applies). */
  productionOnly?: boolean;
}

export const CONFIG_ITEMS: ConfigItem[] = [
  {
    name: 'DATABASE_URL',
    group: 'Core',
    need: 'required',
    without: 'The API cannot start.',
  },
  {
    name: 'JWT_SECRET',
    group: 'Core',
    need: 'required',
    without: 'Nobody can sign in; the API cannot start.',
  },
  {
    name: 'DOMAIN_NAME',
    group: 'Core',
    need: 'required',
    productionOnly: true,
    without: 'Every address falls back to axya.org.',
  },
  {
    name: 'ADMIN_EMAIL',
    group: 'Core',
    need: 'required',
    without: 'Nobody can open this panel.',
  },
  {
    name: 'AI_KEY_SECRET',
    group: 'Secrets',
    need: 'required',
    without:
      'People cannot store their own model keys, and two-factor secrets cannot be sealed.',
  },
  {
    name: 'INTERNAL_API_SECRET',
    group: 'Secrets',
    need: 'required',
    without: 'Calls between the API and the AI service are refused.',
  },
  {
    name: 'RESEND_API_KEY',
    group: 'Mail',
    need: 'required',
    productionOnly: true,
    without:
      'No mail leaves the server: sign-in codes, invitations, and contact messages are dropped.',
  },
  {
    name: 'EMAIL_FROM',
    group: 'Mail',
    need: 'recommended',
    alternatives: ['RESEND_FROM_EMAIL'],
    without: 'Mail is sent from Axya <noreply@axya.org>.',
  },
  {
    name: 'RESEND_WEBHOOK_SECRET',
    group: 'Mail',
    need: 'recommended',
    productionOnly: true,
    without:
      'The Mail page shows no deliveries, bounces, or spam reports, and an address that bounces keeps being sent to.',
  },
  {
    name: 'CONTACT_TO',
    group: 'Mail',
    need: 'optional',
    without: 'Contact messages go to contact@<domain>.',
  },
  {
    name: 'BUCKET_NAME',
    group: 'Storage',
    need: 'recommended',
    without: 'Files go to the bucket named axeom-data.',
  },
  {
    name: 'BUCKET_ENDPOINT_URL',
    group: 'Storage',
    need: 'required',
    without: 'Uploads and PDFs do not work.',
  },
  {
    name: 'BUCKET_ACCESS_KEY_ID',
    group: 'Storage',
    need: 'required',
    without: 'Uploads and PDFs do not work.',
  },
  {
    name: 'BUCKET_SECRET_ACCESS_KEY',
    group: 'Storage',
    need: 'required',
    without: 'Uploads and PDFs do not work.',
  },
  {
    name: 'BUCKET_REGION',
    group: 'Storage',
    need: 'optional',
    without: 'The region is auto.',
  },
  {
    name: 'BUCKET_BASE_URL',
    group: 'Storage',
    need: 'optional',
    without: "Stored files are addressed under the bucket's endpoint.",
  },
  {
    name: 'BUCKET_ENV',
    group: 'Storage',
    need: 'optional',
    without: 'Stored files are kept under the name of this environment.',
  },
  {
    name: 'CHAT_UPLOAD_LIMIT_MB',
    group: 'Storage',
    need: 'optional',
    without: 'A chat holds up to 500 MB of files.',
  },
  {
    name: 'PROJECT_UPLOAD_LIMIT_MB',
    group: 'Storage',
    need: 'optional',
    without: 'A project holds up to 2,048 MB of files.',
  },
  {
    name: 'RECORDING_PIECE_SECONDS',
    group: 'Storage',
    need: 'optional',
    without: 'A recording is transcribed five minutes at a time.',
  },
  {
    name: 'ANTHROPIC_API_KEY',
    group: 'Assistant',
    need: 'optional',
    without: 'The platform cannot answer with Anthropic.',
  },
  {
    name: 'OPENROUTER_API_KEY',
    group: 'Assistant',
    need: 'optional',
    without: 'The platform cannot answer with OpenRouter.',
  },
  {
    name: 'OPENAI_API_KEY',
    group: 'Assistant',
    need: 'optional',
    without: 'The platform cannot answer with OpenAI.',
  },
  {
    name: 'GEMINI_API_KEY',
    group: 'Assistant',
    need: 'optional',
    without: 'The platform cannot answer with Google Gemini.',
  },
  {
    name: 'ANTHROPIC_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's standard Anthropic model is used.",
  },
  {
    name: 'ANTHROPIC_PREMIUM_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's premium Anthropic model is used.",
  },
  {
    name: 'OPENROUTER_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's standard OpenRouter model is used.",
  },
  {
    name: 'OPENROUTER_PREMIUM_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's premium OpenRouter model is used.",
  },
  {
    name: 'OPENAI_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's standard OpenAI model is used.",
  },
  {
    name: 'OPENAI_PREMIUM_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's premium OpenAI model is used.",
  },
  {
    name: 'GEMINI_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's standard Gemini model is used.",
  },
  {
    name: 'GEMINI_PREMIUM_CHAT_MODEL',
    group: 'Assistant',
    need: 'optional',
    without: "The platform's premium Gemini model is used.",
  },
  {
    name: 'OPENAI_BASE_URL',
    group: 'Assistant',
    need: 'optional',
    without: "OpenAI's own address is used.",
  },
  {
    name: 'FUSION_PLATFORM_MODELS',
    group: 'Assistant',
    need: 'optional',
    without:
      "Fusion on the platform's keys drafts with the platform provider's premium, standard, and fast models.",
  },
  {
    name: 'FUSION_DRAFT_TIMEOUT_MS',
    group: 'Assistant',
    need: 'optional',
    without: 'A Fusion draft is given two minutes.',
  },
  {
    name: 'FUSION_DRAFT_IDLE_MS',
    group: 'Assistant',
    need: 'optional',
    without: 'A Fusion draft that sends nothing for 45 seconds is given up.',
  },
  {
    name: 'FUSION_DRAFT_MAX_TOKENS',
    group: 'Assistant',
    need: 'optional',
    without: 'A Fusion draft is at most 4,096 tokens.',
  },
  {
    name: 'SHEAF_MCP_URL',
    group: 'Assistant',
    need: 'optional',
    without:
      "The chat's models cannot search sheaf's copy of arXiv, and paper search asks arXiv's own API (slower, by words only).",
  },
  {
    name: 'SHEAF_MCP_TOKEN',
    group: 'Assistant',
    need: 'optional',
    without:
      "sheaf's search server refuses Axya unless it serves on loopback without tokens.",
  },
  {
    name: 'AXYA_MCP_SERVERS',
    group: 'Assistant',
    need: 'optional',
    without: "The chat's models call no tool servers beyond sheaf.",
  },
  {
    name: 'WEB_SEARCH_PROVIDER',
    group: 'Assistant',
    need: 'recommended',
    without:
      'Answers and research runs cannot search the web; the scholarly indexes still work.',
  },
  {
    name: 'WEB_SEARCH_API_KEY',
    group: 'Assistant',
    need: 'recommended',
    without:
      'Answers and research runs cannot search the web; the scholarly indexes still work.',
  },
  {
    name: 'AI_CHAT_LIVE_IN_DEV',
    group: 'Development',
    need: 'optional',
    without:
      "Outside production, answers on the platform's keys come from the local test model and passages are not embedded, so nothing is spent.",
  },
  {
    name: 'AI_CHAT_PROVIDER',
    group: 'Assistant',
    need: 'optional',
    without:
      'The platform picks Anthropic, then OpenRouter, then Gemini, then OpenAI.',
  },
  {
    name: 'EMBEDDING_PROVIDER',
    group: 'Retrieval',
    need: 'optional',
    without:
      "Passages are found by their words only, not by meaning. Set it to openai, gemini, or voyage to embed people's passages on the platform's key.",
  },
  {
    name: 'EMBEDDING_MODEL',
    group: 'Retrieval',
    need: 'optional',
    without:
      "The provider's default is used: text-embedding-3-small, gemini-embedding-2, or voyage-4.",
  },
  {
    name: 'EMBEDDING_API_KEY',
    group: 'Retrieval',
    need: 'optional',
    without:
      "The provider's chat key is used: OPENAI_API_KEY for openai, GEMINI_API_KEY for gemini. Voyage has no chat key, so voyage needs this one.",
  },
  {
    name: 'PYTHON_SERVER_URL',
    group: 'Assistant',
    need: 'optional',
    without: 'The AI service is reached at ai.<domain>.',
  },
  {
    name: 'TEXER_COMPILER_KEY',
    group: 'Compiler',
    need: 'required',
    productionOnly: true,
    without: 'LaTeX does not compile.',
  },
  {
    name: 'TEXER_COMPILER_URL',
    group: 'Compiler',
    need: 'optional',
    without: "TeXeR's compiler at compile.texer.org is used.",
  },
  {
    name: 'BILLING_PLANS_ACTIVE',
    group: 'Billing',
    need: 'optional',
    without:
      'Paid plans are paused: the site says they are coming soon, and checkout, the Stripe portal, plan changes, and student verification are refused.',
  },
  {
    name: 'STRIPE_SECRET_KEY',
    group: 'Billing',
    need: 'recommended',
    without: 'Nobody can buy a plan.',
  },
  {
    name: 'STRIPE_WEBHOOK_SECRET',
    group: 'Billing',
    need: 'recommended',
    without: 'Payments never change a plan.',
  },
  {
    name: 'STRIPE_PRO_MONTHLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    alternatives: ['STRIPE_PRICE_PRO_MONTHLY'],
    without: 'Pro cannot be bought monthly.',
  },
  {
    name: 'STRIPE_PRO_YEARLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    alternatives: ['STRIPE_PRICE_PRO_YEARLY'],
    without: 'Pro cannot be bought yearly.',
  },
  {
    name: 'STRIPE_MAX_MONTHLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    without: 'Max cannot be bought monthly.',
  },
  {
    name: 'STRIPE_MAX_YEARLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    without: 'Max cannot be bought yearly.',
  },
  {
    name: 'STRIPE_ULTRA_MONTHLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    without: 'Ultra cannot be bought monthly.',
  },
  {
    name: 'STRIPE_ULTRA_YEARLY_PRICE_ID',
    group: 'Billing',
    need: 'recommended',
    without: 'Ultra cannot be bought yearly.',
  },
  {
    name: 'STRIPE_STUDENT_COUPON_ID',
    group: 'Billing',
    need: 'recommended',
    without:
      'Verified students pay the regular price: checkout has no student discount to apply.',
  },
  {
    name: 'SHEERID_PROGRAM_ID',
    group: 'Students',
    need: 'recommended',
    productionOnly: true,
    without:
      'Nobody can verify as a student; Settings does not offer it. Outside production the development verifier stands in.',
  },
  {
    name: 'SHEERID_ACCESS_TOKEN',
    group: 'Students',
    need: 'recommended',
    productionOnly: true,
    without:
      'Nobody can verify as a student; Settings does not offer it. Outside production the development verifier stands in.',
  },
  {
    name: 'SHEERID_WEBHOOK_SECRET',
    group: 'Students',
    need: 'recommended',
    productionOnly: true,
    without:
      'Nobody can verify as a student; Settings does not offer it. Outside production the development verifier stands in.',
  },
  {
    name: 'CONNECTIONS_TOKEN_KEY',
    group: 'Connections',
    need: 'recommended',
    without:
      'Nobody can connect GitHub, Google Drive, Dropbox, OneDrive, or Zotero: their tokens cannot be sealed.',
  },
  {
    name: 'GITHUB_CLIENT_ID',
    group: 'Connections',
    need: 'optional',
    without: 'GitHub cannot be connected.',
  },
  {
    name: 'GITHUB_CLIENT_SECRET',
    group: 'Connections',
    need: 'optional',
    without: 'GitHub cannot be connected.',
  },
  {
    name: 'GITHUB_APP_SLUG',
    group: 'Connections',
    need: 'optional',
    without:
      'Connecting GitHub cannot offer to install the app on more repositories.',
  },
  {
    name: 'GOOGLE_CLIENT_ID',
    group: 'Connections',
    need: 'optional',
    without: 'Google Drive cannot be connected.',
  },
  {
    name: 'GOOGLE_CLIENT_SECRET',
    group: 'Connections',
    need: 'optional',
    without: 'Google Drive cannot be connected.',
  },
  {
    name: 'DROPBOX_CLIENT_ID',
    group: 'Connections',
    need: 'optional',
    without: 'Dropbox cannot be connected.',
  },
  {
    name: 'DROPBOX_CLIENT_SECRET',
    group: 'Connections',
    need: 'optional',
    without: 'Dropbox cannot be connected.',
  },
  {
    name: 'MICROSOFT_CLIENT_ID',
    group: 'Connections',
    need: 'optional',
    without: 'OneDrive cannot be connected.',
  },
  {
    name: 'MICROSOFT_CLIENT_SECRET',
    group: 'Connections',
    need: 'optional',
    without: 'OneDrive cannot be connected.',
  },
  {
    name: 'ZOTERO_CLIENT_KEY',
    group: 'Connections',
    need: 'optional',
    without: 'Zotero cannot be connected or synced.',
  },
  {
    name: 'ZOTERO_CLIENT_SECRET',
    group: 'Connections',
    need: 'optional',
    without: 'Zotero cannot be connected or synced.',
  },
  {
    name: 'VAPID_PUBLIC_KEY',
    group: 'Notifications',
    need: 'recommended',
    without: 'Notifications are not pushed to browsers and phones.',
  },
  {
    name: 'VAPID_PRIVATE_KEY',
    group: 'Notifications',
    need: 'recommended',
    without: 'Notifications are not pushed to browsers and phones.',
  },
  {
    name: 'VAPID_SUBJECT',
    group: 'Notifications',
    need: 'optional',
    without: 'Push services are given no contact address.',
  },
  {
    name: 'REDIS_URL',
    group: 'Live',
    need: 'optional',
    without:
      'The live connection (presence, typing, and changes made by others) reaches only the people on the same copy of the API, and each copy keeps its own rate limits. Fine with one copy; set it before running more.',
  },
  {
    name: 'PAPERS_CONTACT_EMAIL',
    group: 'Papers',
    need: 'recommended',
    alternatives: ['UNPAYWALL_EMAIL'],
    without:
      'Adding a paper by DOI cannot look for a free copy (Unpaywall requires an address), and the paper indexes are asked without one, which some of them answer more slowly.',
  },
  {
    name: 'OPENALEX_API_KEY',
    group: 'Papers',
    need: 'optional',
    without: 'OpenAlex is asked within its free daily allowance.',
  },
  {
    name: 'SEMANTIC_SCHOLAR_API_KEY',
    group: 'Papers',
    need: 'optional',
    without: 'Semantic Scholar is asked at its shared, slower rate.',
  },
  {
    name: 'NCBI_API_KEY',
    group: 'Papers',
    need: 'optional',
    without: 'PubMed is asked at most three times a second instead of ten.',
  },
  {
    name: 'METRICS_TOKEN',
    group: 'Monitoring',
    need: 'recommended',
    without: 'The /metrics route does not exist in production.',
  },
  {
    name: 'SENTRY_DSN',
    group: 'Monitoring',
    need: 'recommended',
    productionOnly: true,
    without:
      'Errors are not reported to Sentry; they are only in the server log.',
  },
  {
    name: 'SENTRY_TRACES_SAMPLE_RATE',
    group: 'Monitoring',
    need: 'optional',
    without: 'No requests are traced; errors are still reported.',
  },
  {
    name: 'ALERT_WEBHOOK_URL',
    group: 'Monitoring',
    need: 'recommended',
    productionOnly: true,
    without:
      'Nobody is told when a service goes down, reads fail in a burst, or mail bounces: only this panel shows it.',
  },
  {
    name: 'FRONTEND_URL',
    group: 'Core',
    need: 'optional',
    without: 'The site is at the address DOMAIN_NAME gives.',
  },
  {
    name: 'TRUST_PROXY_HOPS',
    group: 'Core',
    need: 'optional',
    without:
      'One proxy is trusted in production and none elsewhere, for rate limits by address.',
  },
];

/** Settings the code reads that are not listed above, each with why: the environment's own name and port, and the platform's deployment details. */
export const UNLISTED_SETTINGS = [
  'NODE_ENV',
  'PORT',
  'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_ENVIRONMENT_NAME',
  'RAILWAY_GIT_BRANCH',
  'RAILWAY_GIT_COMMIT_SHA',
];

export interface ConfigCheck {
  name: string;
  group: string;
  need: ConfigNeed;
  set: boolean;
  /** Missing and needed here: required, or required in production while this is production. */
  problem: boolean;
  without: string;
}

/** Each setting by name with whether it is set; never its value. */
export function checkConfig(
  read: (name: string) => string | undefined,
  production: boolean,
): ConfigCheck[] {
  const isSet = (name: string) => !!read(name)?.trim();
  return CONFIG_ITEMS.map((item) => {
    const set = isSet(item.name) || (item.alternatives ?? []).some(isSet);
    const need: ConfigNeed =
      item.productionOnly && !production && item.need === 'required'
        ? 'recommended'
        : item.need;
    return {
      name: item.name,
      group: item.group,
      need,
      set,
      problem: !set && need === 'required',
      without: item.without,
    };
  });
}
