import {
  ArgumentsHost,
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  BadGatewayException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';
import type { ReportContext } from '../monitoring/error-reporting';

interface Sent {
  status?: number;
  body?: Record<string, unknown>;
}

function hostFor(
  sent: Sent,
  options: { headersSent?: boolean; type?: string; route?: string } = {},
) {
  const response = {
    headersSent: options.headersSent ?? false,
    status(code: number) {
      sent.status = code;
      return response;
    },
    json(body: Record<string, unknown>) {
      sent.body = body;
      return response;
    },
  };
  return {
    getType: () => options.type ?? 'http',
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({
        method: 'GET',
        path: '/chats/6f1c2d3e-1111-4222-8333-944455556666',
        baseUrl: '',
        ...(options.route ? { route: { path: options.route } } : {}),
      }),
    }),
  } as unknown as ArgumentsHost;
}

describe('GlobalExceptionFilter', () => {
  const filter = new GlobalExceptionFilter();
  const savedEnv = process.env.NODE_ENV;
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env.NODE_ENV = savedEnv;
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  const run = (exception: unknown, production: boolean) => {
    process.env.NODE_ENV = production ? 'production' : 'development';
    const sent: Sent = {};
    filter.catch(exception, hostFor(sent));
    return sent;
  };

  it('keeps a 4xx as written, including validation messages and extra fields', () => {
    const sent = run(
      new BadRequestException({
        message: ['Give the project a title.'],
        secondsRemaining: 12,
      }),
      true,
    );
    expect(sent.status).toBe(400);
    expect(sent.body).toMatchObject({
      statusCode: 400,
      message: ['Give the project a title.'],
      secondsRemaining: 12,
    });
  });

  it('answers a body the server would not read as the caller’s mistake (413 too large, 400 not JSON), not as a failure of ours', () => {
    // What express's body parser raises: a plain Error carrying its own status and a type, never an HttpException.
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      type: 'entity.too.large',
    });
    const notJson = Object.assign(
      new SyntaxError('Unexpected token } in JSON at position 3'),
      { status: 400, type: 'entity.parse.failed' },
    );
    for (const production of [true, false]) {
      expect(run(tooLarge, production)).toMatchObject({
        status: 413,
        body: { statusCode: 413, message: 'That request is too large.' },
      });
      expect(run(notJson, production)).toMatchObject({
        status: 400,
        body: {
          statusCode: 400,
          message: 'The request body could not be read. Send valid JSON.',
        },
      });
    }
    // An error that only happens to carry a status is still ours.
    expect(
      run(Object.assign(new Error('boom'), { status: 400 }), true).status,
    ).toBe(500);
  });

  it('never shows the text of an unexpected error in production', () => {
    const sent = run(
      new Error('Cannot read properties of undefined (reading id)'),
      true,
    );
    expect(sent.status).toBe(500);
    expect(JSON.stringify(sent.body)).not.toContain('undefined');
    expect(sent.body?.message).toBe(
      'Something went wrong on our side. Try again in a moment.',
    );
    expect(sent.body?.timestamp).toBeDefined();
  });

  it('shows an unexpected error outside production, for whoever is debugging', () => {
    const sent = run(new Error('boom'), false);
    expect(sent.status).toBe(500);
    expect(sent.body?.message).toBe('boom');
  });

  it('never shows database text, in any environment and at any status', () => {
    for (const production of [true, false]) {
      const sent = run(
        new BadRequestException(
          'Invalid `this.prisma.chat.update()` invocation: column chats.title does not exist in the current database',
        ),
        production,
      );
      expect(sent.status).toBe(500);
      expect(JSON.stringify(sent.body)).not.toContain('chats.title');
    }
  });

  it('lets a deliberate 503 keep its own sentence in production', () => {
    const sent = run(
      new ServiceUnavailableException(
        'The LaTeX compiler is busy. Try again in a moment.',
      ),
      true,
    );
    expect(sent.status).toBe(503);
    expect(sent.body?.message).toBe(
      'The LaTeX compiler is busy. Try again in a moment.',
    );
  });

  it('replaces a 503 that carries raw network text', () => {
    const sent = run(
      new ServiceUnavailableException('connect ECONNREFUSED 10.0.0.12:8000'),
      true,
    );
    expect(sent.status).toBe(503);
    expect(JSON.stringify(sent.body)).not.toContain('10.0.0.12');
  });

  it('writes nothing once a streamed answer has sent its headers, and nothing for a WebSocket error', () => {
    const streamed: Sent = {};
    filter.catch(new Error('late'), hostFor(streamed, { headersSent: true }));
    expect(streamed).toEqual({});
    const socket: Sent = {};
    filter.catch(new Error('ws'), hostFor(socket, { type: 'ws' }));
    expect(socket).toEqual({});
  });
});

describe('which errors are reported to Sentry', () => {
  const filter = new GlobalExceptionFilter();
  const reported: { exception: unknown; context: ReportContext }[] = [];
  filter.report = (exception, context) => {
    reported.push({ exception, context });
    return 'request-id-1';
  };
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  beforeEach(() => {
    reported.length = 0;
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  const run = (exception: unknown, route?: string) => {
    const sent: Sent = {};
    filter.catch(exception, hostFor(sent, { route }));
    return sent;
  };

  it('reports an unexpected error, by route pattern, and answers with the same request id', () => {
    const sent = run(new Error('boom'), '/chats/:id');
    expect(reported).toHaveLength(1);
    expect(reported[0].context).toEqual({
      route: 'GET /chats/:id',
      status: 500,
      deliberate: false,
    });
    expect(sent.body?.request_id).toBe('request-id-1');
  });

  it('reports a 5xx raised on purpose, marked as such', () => {
    run(new ServiceUnavailableException('The compiler is busy.'));
    run(new BadGatewayException());
    expect(reported.map((item) => item.context)).toEqual([
      { route: 'GET (no route)', status: 503, deliberate: true },
      { route: 'GET (no route)', status: 502, deliberate: true },
    ]);
  });

  it('reports database text whatever status it came with', () => {
    run(
      new BadRequestException('Invalid `this.prisma.chat.update()` invocation'),
    );
    expect(reported).toHaveLength(1);
    expect(reported[0].context.status).toBe(500);
  });

  it('never reports a 4xx refusal or a body the parser would not read', () => {
    run(new BadRequestException('Give the project a title.'));
    run(new UnauthorizedException());
    run(new ForbiddenException());
    run(new NotFoundException());
    run(
      Object.assign(new Error('request entity too large'), {
        status: 413,
        type: 'entity.too.large',
      }),
    );
    expect(reported).toEqual([]);
  });

  it('reports nothing for a WebSocket error, which the gateway handles', () => {
    filter.catch(new Error('ws'), hostFor({}, { type: 'ws' }));
    expect(reported).toEqual([]);
  });
});
