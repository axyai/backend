import type { ErrorEvent } from '@sentry/nestjs';
import { sentryOptions, tracesSampleRate } from './error-reporting';
import {
  framePath,
  routePattern,
  scrubEvent,
  scrubSpan,
  scrubText,
} from './scrub';

/** An event as the SDK could hand it over with every option at its most generous: everything the report must never carry, beside what it keeps. */
function generousEvent(): ErrorEvent {
  return {
    type: undefined,
    event_id: 'abc123',
    timestamp: 1_700_000_000,
    level: 'error',
    platform: 'node',
    environment: 'production',
    release: '1a2b3c4d5e6f',
    server_name: 'build-box-of-someone',
    transaction:
      'GET /chats/6f1c2d3e-1111-4222-8333-944455556666?share=secret-share-token',
    message:
      'Answering "the private question someone asked about their thesis"',
    exception: {
      values: [
        {
          type: 'Error',
          value:
            'Could not summarise "Chapter 3 of my unpublished thesis on knots" for jane.doe@example.org at https://api.axya.org/chats/1?token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl with key sk-ant-api03-abcdefghijklmnopqrstuvwx\n  data: { text: "the whole uploaded file contents" }',
          mechanism: { type: 'auto.http', handled: false },
          stacktrace: {
            frames: [
              {
                filename:
                  '/home/someone/Ventures/Axya/backend/src/chats/chats.service.ts',
                function: 'ChatsService.summarise',
                lineno: 42,
                colno: 7,
                in_app: true,
                vars: {
                  message: 'the private question',
                  apiKey: 'sk-live-1234567890',
                },
                pre_context: ['const secret = process.env.JWT_SECRET;'],
                context_line: 'throw new Error(text);',
                post_context: ['}'],
                abs_path:
                  '/home/someone/Ventures/Axya/backend/src/chats/chats.service.ts',
              },
            ],
          },
        },
      ],
    },
    request: {
      url: 'https://api.axya.org/chats/1?token=abc',
      method: 'POST',
      query_string: 'token=abc',
      cookies: { accessToken: 'eyJ.cookie.value' },
      headers: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig',
        cookie: 'accessToken=eyJ.cookie.value; refreshToken=r',
      },
      data: {
        message: 'the private question',
        file: 'the whole uploaded file contents',
      },
    },
    user: {
      id: 'user-1',
      email: 'jane.doe@example.org',
      username: 'janedoe',
      name: 'Jane Doe',
      ip_address: '203.0.113.9',
    },
    breadcrumbs: [{ message: 'POST /auth/verify-login {"code":"123456"}' }],
    extra: { body: { message: 'the private question' } },
    tags: {
      request_id: '0f6e2a4c-0000-4000-8000-000000000001',
      status: '500',
      user_email: 'jane.doe@example.org',
      route: 'GET /chats/6f1c2d3e-1111-4222-8333-944455556666',
    },
    contexts: {
      runtime: { name: 'node', version: 'v22.13.0' },
      trace: { trace_id: 't'.repeat(32), span_id: 's'.repeat(16) },
      os: { name: 'Linux', kernel_version: '7.0.0-someone' },
      device: { memory_size: 34359738368 },
      nextjs: { request_path: '/chat/1?token=abc' },
    },
    modules: { express: '5.0.0' },
  };
}

const PRIVATE = [
  'jane.doe@example.org',
  'Jane Doe',
  'janedoe',
  '203.0.113.9',
  'the private question',
  'the whole uploaded file contents',
  'unpublished thesis',
  'Bearer',
  'accessToken',
  'refreshToken',
  'eyJ',
  'sk-ant-api03',
  'sk-live',
  'token=',
  'share=',
  'secret-share-token',
  'JWT_SECRET',
  '123456',
  'build-box-of-someone',
  '/home/someone',
  'kernel_version',
  'memory_size',
  'request_path',
  'query_string',
  'cookies',
  'headers',
  'breadcrumbs',
  'user_email',
  'vars',
  'pre_context',
  'context_line',
  'abs_path',
  'express',
];

describe('what an error report may carry', () => {
  const sent = scrubEvent(generousEvent());
  const text = JSON.stringify(sent);

  it('drops every field that can hold a person, a secret, or what they wrote', () => {
    for (const fragment of PRIVATE) expect(text).not.toContain(fragment);
    expect(sent).not.toHaveProperty('request');
    expect(sent).not.toHaveProperty('user');
    expect(sent).not.toHaveProperty('breadcrumbs');
    expect(sent).not.toHaveProperty('extra');
    expect(sent).not.toHaveProperty('server_name');
    expect(sent).not.toHaveProperty('modules');
  });

  it('keeps the error, its stack, the route pattern, the environment, and the request id', () => {
    expect(sent).toMatchObject({
      event_id: 'abc123',
      level: 'error',
      environment: 'production',
      release: '1a2b3c4d5e6f',
      transaction: 'GET /chats/:id',
      tags: {
        request_id: '0f6e2a4c-0000-4000-8000-000000000001',
        status: '500',
        route: 'GET /chats/:id',
      },
      contexts: {
        runtime: { name: 'node', version: 'v22.13.0' },
        trace: { trace_id: 't'.repeat(32) },
      },
    });
    const [error] = sent!.exception!.values!;
    expect(error.type).toBe('Error');
    expect(error.value).toMatch(/^Could not summarise/);
    expect(error.value).toContain('https://api.axya.org/chats/1');
    expect(error.stacktrace!.frames![0]).toEqual({
      filename: 'src/chats/chats.service.ts',
      function: 'ChatsService.summarise',
      lineno: 42,
      colno: 7,
      in_app: true,
    });
  });

  it('keeps one line of an error, without addresses, keys, query strings, or long quoted text', () => {
    expect(scrubText('first line\n  data: { text: "secret" }')).toBe(
      'first line',
    );
    expect(scrubText('mail to a.b+c@example.com failed')).toBe(
      'mail to [email] failed',
    );
    expect(scrubText('GET https://x.org/p?code=123&state=abc failed')).toBe(
      'GET https://x.org/p failed',
    );
    expect(scrubText('short "quote" stays')).toBe('short "quote" stays');
    expect(scrubText('word '.repeat(200))).toHaveLength(300);
    expect(scrubText(undefined)).toBe('');
  });

  it('turns a path into its pattern', () => {
    expect(routePattern('/chats/6f1c2d3e-1111-4222-8333-944455556666')).toBe(
      '/chats/:id',
    );
    expect(routePattern('GET /papers/123/pages/4?x=1')).toBe(
      'GET /papers/:id/pages/:id',
    );
    expect(routePattern('POST /users/someone@example.org')).toBe(
      'POST /users/:id',
    );
    expect(routePattern('GET /chat/[id]')).toBe('GET /chat/[id]');
    expect(routePattern('')).toBeUndefined();
  });

  it('names a stack file from the project or the package, never from the machine', () => {
    expect(framePath('/home/x/Axya/backend/dist/main.js')).toBe('dist/main.js');
    expect(framePath('/app/node_modules/@nestjs/core/router.js')).toBe(
      'node_modules/@nestjs/core/router.js',
    );
    expect(framePath('/Users/someone/elsewhere/file.js')).toBe('file.js');
    expect(framePath('app:///_next/static/chunks/a.js?v=1')).toBe(
      '_next/static/chunks/a.js',
    );
  });

  it('keeps of a span only what kind of work it was and how it ended', () => {
    const span = scrubSpan({
      trace_id: 't',
      span_id: 's',
      name: 'GET /chats/123?token=abc',
      start_timestamp: 1,
      status: 'ok',
      is_segment: true,
      attributes: {
        'http.request.method': 'GET',
        'http.response.status_code': 200,
        'http.route': '/chats/:id',
        'url.full': 'https://api.axya.org/chats/123?token=abc',
        'url.query': 'token=abc',
        'db.statement': 'SELECT * FROM users WHERE email = $1',
        'client.address': '203.0.113.9',
        'user_agent.original': 'Mozilla',
        'sentry.op': 'http.server',
      },
    });
    expect(span.name).toBe('GET /chats/:id');
    expect(span.attributes).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': 200,
      'http.route': '/chats/:id',
      'sentry.op': 'http.server',
    });
  });
});

describe('how Sentry is started', () => {
  it('stays off without SENTRY_DSN, and in tests', () => {
    expect(sentryOptions({ NODE_ENV: 'production' })).toBeNull();
    expect(
      sentryOptions({ NODE_ENV: 'test', SENTRY_DSN: 'https://k@o.ingest/1' }),
    ).toBeNull();
  });

  it('collects nothing personal, traces nothing by default, and scrubs before sending', () => {
    const options = sentryOptions({
      NODE_ENV: 'production',
      SENTRY_DSN: 'https://k@o.ingest/1',
    })!;
    expect(options.dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    });
    expect(options).not.toHaveProperty('tracesSampleRate');
    expect(options.maxBreadcrumbs).toBe(0);
    expect(options.serverName).toBe('api');
    const kept = (
      options.integrations as (
        defaults: { name: string }[],
      ) => { name: string }[]
    )([
      { name: 'Http' },
      { name: 'RequestData' },
      { name: 'ContextLines' },
      { name: 'LocalVariables' },
      { name: 'Console' },
      { name: 'OnUncaughtException' },
    ]).map((integration) => integration.name);
    expect(kept).toEqual(['Http', 'OnUncaughtException']);
    const event = options.beforeSend!(generousEvent(), {}) as ErrorEvent;
    expect(event).not.toHaveProperty('request');
    expect(event).not.toHaveProperty('user');
  });

  it('reads the trace rate as a share, with 0 meaning off', () => {
    expect(tracesSampleRate(undefined)).toBe(0);
    expect(tracesSampleRate('')).toBe(0);
    expect(tracesSampleRate('abc')).toBe(0);
    expect(tracesSampleRate('-1')).toBe(0);
    expect(tracesSampleRate('0.05')).toBe(0.05);
    expect(tracesSampleRate('3')).toBe(1);
    expect(
      sentryOptions({
        SENTRY_DSN: 'https://k@o.ingest/1',
        SENTRY_TRACES_SAMPLE_RATE: '0.1',
      })?.tracesSampleRate,
    ).toBe(0.1);
  });
});
