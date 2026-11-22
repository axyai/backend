/**
 * Test helpers only (the name keeps it out of the build and out of the test list). A fake OpenAI-compatible provider on 127.0.0.1 with an ephemeral port, made with Node's `http` module, so the AI layer's tests never call a real provider. It lists models for one good key, streams chat completions the way OpenAI does, and can be told to stall, to drop the connection part way, or to refuse; it records every chat request and whether the caller hung up before it finished. Also a stand-in for Express's request and response that collects server-sent events.
 */
import { EventEmitter } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export const GOOD_KEY = 'sk-fake-good-key-0123456789abcdef';
export const BAD_KEY = 'sk-fake-bad-key-9876543210fedcba';
/** A string the fake puts in its error bodies; it must never reach a person. */
export const PROVIDER_SECRET_WORDS = 'internal-provider-detail-7781';

/** What the next chat completion does: answer, stall (with or without a first chunk), drop the connection after two chunks, or refuse with 400. */
export type FakeMode =
  'answer' | 'stall' | 'stall-silent' | 'break' | 'refuse' | 'empty';

export interface ChatRequestRecord {
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    max_tokens?: number;
    max_completion_tokens?: number;
  };
  /** The caller closed the connection before the fake finished answering. */
  closedEarly: boolean;
}

export interface FakeProvider {
  url: string;
  mode: FakeMode;
  contextLength: number;
  answer: string[];
  requests: ChatRequestRecord[];
  modelListCalls: number;
  /** Resolves when the next chat request arrives (or has arrived). */
  nextRequest(): Promise<ChatRequestRecord>;
  /** Resolves when the given request's connection closes. */
  closed(record: ChatRequestRecord): Promise<void>;
  close(): Promise<void>;
}

const chunk = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const delta = (content: string) =>
  chunk({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-large',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  });

export async function startFakeProvider(): Promise<FakeProvider> {
  const waiting: Array<() => void> = [];
  const closings = new Map<ChatRequestRecord, Promise<void>>();
  const fake: FakeProvider = {
    url: '',
    mode: 'answer',
    contextLength: 200_000,
    answer: ['Hello', ' from', ' the', ' fake', ' model.'],
    requests: [],
    modelListCalls: 0,
    nextRequest: () =>
      new Promise((resolve) => {
        const seen = fake.requests.length;
        const check = () =>
          fake.requests.length > seen
            ? resolve(fake.requests[fake.requests.length - 1])
            : waiting.push(check);
        check();
      }),
    closed: (record) => closings.get(record) ?? Promise.resolve(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };

  const authorized = (req: IncomingMessage) =>
    req.headers.authorization === `Bearer ${GOOD_KEY}`;

  const handle = (req: IncomingMessage, res: ServerResponse, raw: string) => {
    if (!authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Incorrect API key provided: ${String(req.headers.authorization)} ${PROVIDER_SECRET_WORDS}`,
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      fake.modelListCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'fake-large', context_length: fake.contextLength },
            { id: 'fake-small', context_length: fake.contextLength },
            { id: 'text-embedding-fake' },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const record: ChatRequestRecord = {
        body: JSON.parse(raw) as ChatRequestRecord['body'],
        closedEarly: false,
      };
      fake.requests.push(record);
      closings.set(
        record,
        new Promise((resolve) =>
          res.on('close', () => {
            if (!res.writableFinished) record.closedEarly = true;
            resolve();
          }),
        ),
      );
      for (const wake of waiting.splice(0)) wake();
      const mode = fake.mode;
      if (mode === 'refuse') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Bad request from ${GOOD_KEY}: ${PROVIDER_SECRET_WORDS}`,
            },
          }),
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.flushHeaders();
      if (mode === 'stall-silent') return;
      if (mode === 'empty') {
        res.end('data: [DONE]\n\n');
        return;
      }
      const parts = mode === 'answer' ? fake.answer : fake.answer.slice(0, 2);
      let i = 0;
      const next = () => {
        if (res.destroyed) return;
        if (i < parts.length) {
          res.write(delta(parts[i++]));
          setTimeout(next, 5);
          return;
        }
        if (mode === 'stall') return;
        if (mode === 'break') {
          res.socket?.destroy();
          return;
        }
        res.write(
          chunk({
            id: 'chatcmpl-fake',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fake-large',
            choices: [],
            usage: {
              prompt_tokens: 42,
              completion_tokens: 7,
              total_tokens: 49,
            },
          }),
        );
        res.end('data: [DONE]\n\n');
      };
      next();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found.' } }));
  };

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (part: string) => (raw += part));
    req.on('end', () => handle(req, res, raw));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return fake;
}

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Enough of Express's request and response for the streamed chat route: it collects what is written, and `hangUp()` closes it the way a browser's Stop does. */
export class FakeSse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  written: string[] = [];
  writableEnded = false;
  writableFinished = false;
  headersSent = false;
  readonly req = new EventEmitter();

  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  flushHeaders() {
    this.headersSent = true;
  }
  write(text: string) {
    this.written.push(text);
    this.emit('wrote', text);
    return true;
  }
  end() {
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit('close');
  }
  /** The browser goes away before the answer ends. */
  hangUp() {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.emit('close');
  }
  /** Hangs up as soon as an event of this type is written. */
  hangUpOn(type: string) {
    this.on('wrote', (text: string) => {
      if (text.startsWith(`event: ${type}\n`))
        setImmediate(() => this.hangUp());
    });
  }

  /** The events written so far, in order; comments are left out. */
  events(): SseEvent[] {
    return this.written
      .join('')
      .split('\n\n')
      .filter((frame) => frame.startsWith('event: '))
      .map((frame) => {
        const [eventLine, dataLine] = frame.split('\n');
        return {
          event: eventLine.slice('event: '.length),
          data: JSON.parse(dataLine.slice('data: '.length)) as Record<
            string,
            unknown
          >,
        };
      });
  }
}
