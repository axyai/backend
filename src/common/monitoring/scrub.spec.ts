import type { ErrorEvent } from '@sentry/nestjs';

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

  it('drops every field that can hold a person, a secret, or what they wrote', () => {
  });

  it('keeps the error, its stack, the route pattern, the environment, and the request id', () => {
  });

  it('keeps one line of an error, without addresses, keys, query strings, or long quoted text', () => {
  });

  it('turns a path into its pattern', () => {
  });

  it('names a stack file from the project or the package, never from the machine', () => {
  });

  it('keeps of a span only what kind of work it was and how it ended', () => {
  });
});

describe('how Sentry is started', () => {
  it('stays off without SENTRY_DSN, and in tests', () => {
  });

  it('collects nothing personal, traces nothing by default, and scrubs before sending', () => {
  });

  it('reads the trace rate as a share, with 0 meaning off', () => {
  });
});
