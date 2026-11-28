/**
 * Redis publish and subscribe over the Redis protocol (RESP2), with nothing but Node's own sockets: the backend has no Redis client package, and the live connection needs only PUBLISH and SUBSCRIBE on one channel. `RedisCommands` adds plain request and reply on a third connection, for the few counters that must hold across copies (common/attempt-counter.ts). Two connections, as Redis requires (a subscribed connection takes no other commands). Each reconnects by itself with a growing pause and subscribes again; while the publishing connection is down, messages are dropped rather than queued without bound, which the live layer tolerates (pages catch up on reconnect, documents resync on join). Payloads are binary-safe. `REDIS_URL` is `redis://[user:password@]host[:port]` or `rediss://` for TLS.
 */
import { Logger } from '@nestjs/common';
import * as net from 'net';
import * as tls from 'tls';

type Reply = string | number | Buffer | null | Error | Reply[];

/** Encodes one command as a RESP array of bulk strings. */
export function encodeCommand(parts: (string | Buffer)[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${parts.length}\r\n`)];
  for (const part of parts) {
    const body = typeof part === 'string' ? Buffer.from(part) : part;
    chunks.push(Buffer.from(`$${body.length}\r\n`), body, Buffer.from('\r\n'));
  }
  return Buffer.concat(chunks);
}

/** The most one reply may hold before it is taken as hostile and the connection closed: far above the largest live message (live-limits.ts), far below what would exhaust memory. */
export const MAX_REPLY_BYTES = 64 * 1024 * 1024;
/** Nesting deeper than any reply the backend asks for; deeper is refused rather than recursed into. */
const MAX_REPLY_DEPTH = 8;

/** Reads complete RESP replies from a growing buffer; incomplete input stays for the next chunk. A reply waiting for a long body is not copied again with each chunk: the chunks are kept aside until the body can be whole. Throws on a reply that is not RESP, nests too deep, or would hold more than MAX_REPLY_BYTES; the caller closes the connection. */
export class RespReader {
  private buffer: Buffer = Buffer.alloc(0);
  /** Chunks kept aside, with their length, until the buffer reaches `need` bytes. */
  private waiting: Buffer[] = [];
  private waitingBytes = 0;
  private need = 0;

  push(chunk: Buffer): Reply[] {
    if (
      this.need > 0 &&
      this.buffer.length + this.waitingBytes + chunk.length < this.need
    ) {
      this.waiting.push(chunk);
      this.waitingBytes += chunk.length;
      return [];
    }
    this.buffer =
      this.buffer.length === 0 && this.waiting.length === 0
        ? chunk
        : Buffer.concat([this.buffer, ...this.waiting, chunk]);
    this.waiting = [];
    this.waitingBytes = 0;
    this.need = 0;
    const replies: Reply[] = [];
    for (;;) {
      const parsed = this.parse(0, 0);
      if (!parsed) break;
      replies.push(parsed.value);
      this.buffer = this.buffer.subarray(parsed.end);
    }
    if (this.buffer.length > MAX_REPLY_BYTES)
      throw new Error('A reply from Redis is too large.');
    return replies;
  }

  private line(start: number): { text: string; end: number } | null {
    const at = this.buffer.indexOf('\r\n', start);
    if (at < 0) {
      if (this.buffer.length - start > 64 * 1024)
        throw new Error('A reply line from Redis is too long.');
      return null;
    }
    return { text: this.buffer.toString('utf8', start + 1, at), end: at + 2 };
  }

  private parse(
    start: number,
    depth: number,
  ): { value: Reply; end: number } | null {
    if (depth > MAX_REPLY_DEPTH) throw new Error('A reply nests too deep.');
    if (start >= this.buffer.length) return null;
    const kind = String.fromCharCode(this.buffer[start]);
    const head = this.line(start);
    if (!head) return null;
    switch (kind) {
      case '+':
        return { value: head.text, end: head.end };
      case '-':
        return { value: new Error(head.text), end: head.end };
      case ':':
        return { value: Number(head.text), end: head.end };
      case '$': {
        const length = Number(head.text);
        if (!Number.isSafeInteger(length) || length > MAX_REPLY_BYTES)
          throw new Error('A reply from Redis is too large.');
        if (length < 0) return { value: null, end: head.end };
        if (this.buffer.length < head.end + length + 2) {
          // Nothing can be read before this body is whole: wait for it without copying.
          this.need = head.end + length + 2;
          return null;
        }
        return {
          value: Buffer.from(this.buffer.subarray(head.end, head.end + length)),
          end: head.end + length + 2,
        };
      }
      case '*': {
        const count = Number(head.text);
        if (!Number.isSafeInteger(count) || count > MAX_REPLY_BYTES)
          throw new Error('A reply from Redis is too large.');
        if (count < 0) return { value: null, end: head.end };
        const items: Reply[] = [];
        let at = head.end;
        for (let i = 0; i < count; i += 1) {
          const item = this.parse(at, depth + 1);
          if (!item) return null;
          items.push(item.value);
          at = item.end;
        }
        return { value: items, end: at };
      }
      default:
        throw new Error('Unexpected reply from Redis.');
    }
  }
}

interface Target {
  host: string;
  port: number;
  tls: boolean;
  username: string | null;
  password: string | null;
}

export function parseRedisUrl(raw: string): Target {
  const url = new URL(raw);
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:')
    throw new Error('REDIS_URL must start with redis:// or rediss://.');
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    tls: url.protocol === 'rediss:',
    username: url.username ? decodeURIComponent(url.username) : null,
    password: url.password ? decodeURIComponent(url.password) : null,
  };
}

/** One connection that keeps itself open: it authenticates, runs `onReady`, and hands every reply to `onReply`. */
class RedisLink {
  private socket: net.Socket | null = null;
  private reader = new RespReader();
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private openedAt = 0;
  private failedQuickly = 0;
  ready = false;

  constructor(
    private readonly target: Target,
    private readonly name: string,
    private readonly logger: Logger,
    private readonly onReady: (link: RedisLink) => void,
    private readonly onReply: (reply: Reply) => void,
    /** Hands refusals to `onReply` too (a command connection pairs every reply with its command), and is told when the connection closes. */
    private readonly commands: { onClose: () => void } | null = null,
  ) {
    this.open();
  }

  private open() {
    if (this.closed) return;
    this.reader = new RespReader();
    const socket = this.target.tls
      ? tls.connect({
          host: this.target.host,
          port: this.target.port,
          servername: this.target.host,
        })
      : net.connect({ host: this.target.host, port: this.target.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.once(this.target.tls ? 'secureConnect' : 'connect', () => {
      if (this.target.password !== null) {
        const auth = this.target.username
          ? ['AUTH', this.target.username, this.target.password]
          : ['AUTH', this.target.password];
        socket.write(encodeCommand(auth));
      }
      this.attempt = 0;
      this.openedAt = Date.now();
      this.ready = true;
      this.onReady(this);
    });
    socket.on('data', (chunk: Buffer) => {
      let replies: Reply[];
      try {
        replies = this.reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const reply of replies) {
        // Only the reply's kind is logged, never what it carries.
        if (reply instanceof Error && !this.commands)
          this.logger.warn(`Redis (${this.name}) refused a command.`);
        else this.onReply(reply);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.ready = false;
      this.commands?.onClose();
      if (this.closed) return;
      // A connection that closed soon after it opened still counts toward the pause, so a server that accepts and drops at once is not called twice a second for ever.
      if (Date.now() - this.openedAt < 10_000)
        this.attempt = Math.max(this.attempt, this.failedQuickly++);
      else this.failedQuickly = 0;
      const wait = Math.min(30_000, 500 * 2 ** this.attempt);
      this.attempt += 1;
      if (this.attempt === 1 || this.attempt % 10 === 0)
        this.logger.warn(
          `The Redis ${this.name} connection closed; reconnecting.`,
        );
      this.timer = setTimeout(() => this.open(), wait);
    });
  }

  /** Writes a command; false when the connection is down, or when Redis has fallen so far behind that what waits to be written passes MAX_UNSENT_BYTES (it is dropped rather than held without bound). */
  send(parts: (string | Buffer)[]): boolean {
    if (!this.ready || !this.socket) return false;
    if (this.socket.writableLength > MAX_UNSENT_BYTES) return false;
    this.socket.write(encodeCommand(parts));
    return true;
  }

  /** Closes this connection to open it again (a command connection out of step with its replies). */
  reset() {
    this.socket?.destroy();
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.destroy();
  }
}

/** What may wait in a connection's outgoing buffer while Redis is slow; past it, commands are dropped. */
export const MAX_UNSENT_BYTES = 16 * 1024 * 1024;

/** Commands that may wait for their replies on the command connection; past it, new ones are refused at once. */
const MAX_PENDING = 1_000;

/**
 * Request and reply over one connection that keeps itself open. Replies come back in the order the commands were sent, so each command waits in a queue for the next reply. A command not answered within `timeoutMs` is refused to its caller but keeps its place in the queue, so the late reply is matched to it and not to the next command. While the connection is down, or the queue is full, a command is refused at once: callers fall back to counting on their own copy (common/attempt-counter.ts).
 */
export class RedisCommands {
  private readonly logger = new Logger(RedisCommands.name);
  private readonly link: RedisLink;
  private readonly pending: {
    settle: ((reply: Reply) => void) | null;
  }[] = [];

  constructor(
    url: string,
    private readonly timeoutMs = 1_000,
  ) {
    const target = parseRedisUrl(url);
    this.link = new RedisLink(
      target,
      'command',
      this.logger,
      () => {
        // The AUTH the link sent on connecting has its own reply.
        if (target.password !== null) this.pending.push({ settle: null });
      },
      (reply) => {
        const next = this.pending.shift();
        if (!next) return this.link.reset();
        next.settle?.(reply);
      },
      { onClose: () => this.failAll() },
    );
  }

  /** Sends one command and resolves with its reply; rejects on a refusal, a timeout, or a connection that is down. */
  command(parts: (string | Buffer)[]): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      if (this.pending.length >= MAX_PENDING)
        return reject(new Error('Redis is not keeping up.'));
      let done = false;
      const entry = {
        settle: (reply: Reply) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (reply instanceof Error) reject(new Error('Redis refused.'));
          else resolve(reply);
        },
      };
      const timer = setTimeout(
        () => entry.settle(new Error('Redis did not answer in time.')),
        this.timeoutMs,
      );
      timer.unref();
      this.pending.push(entry);
      if (!this.link.send(parts)) {
        this.pending.pop();
        entry.settle(new Error('Redis is not connected.'));
      }
    });
  }

  private failAll() {
    const waiting = this.pending.splice(0);
    for (const entry of waiting)
      entry.settle?.(new Error('The Redis connection closed.'));
  }

  close() {
    this.link.close();
    this.failAll();
  }
}

/** A publisher and a subscriber on one channel. */
export class RedisPubSub {
  private readonly logger = new Logger(RedisPubSub.name);
  private readonly publisher: RedisLink;
  private readonly subscriber: RedisLink;

  constructor(
    url: string,
    private readonly channel: string,
    onMessage: (payload: Buffer) => void,
  ) {
    const target = parseRedisUrl(url);
    this.publisher = new RedisLink(
      target,
      'publish',
      this.logger,
      () => undefined,
      () => undefined,
    );
    this.subscriber = new RedisLink(
      target,
      'subscribe',
      this.logger,
      (link) => link.send(['SUBSCRIBE', channel]),
      (reply) => {
        if (
          Array.isArray(reply) &&
          reply.length === 3 &&
          Buffer.isBuffer(reply[0]) &&
          reply[0].toString() === 'message' &&
          Buffer.isBuffer(reply[2])
        )
          onMessage(reply[2]);
      },
    );
  }

  publish(payload: Buffer): boolean {
    return this.publisher.send(['PUBLISH', this.channel, payload]);
  }

  close() {
    this.publisher.close();
    this.subscriber.close();
  }
}

/** Asks Redis once whether it answers: connects, authenticates when the address carries a password, sends PING, and resolves on PONG. Rejects with a plain sentence on a refusal, a closed connection, or the signal (the caller's deadline); the address and password never appear in what it says. */
export function pingRedis(url: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let target: Target;
    try {
      target = parseRedisUrl(url);
    } catch (error) {
      reject(
        error instanceof Error
          ? error
          : new Error('REDIS_URL is not an address.'),
      );
      return;
    }
    const socket = target.tls
      ? tls.connect({
          host: target.host,
          port: target.port,
          servername: target.host,
        })
      : net.connect({ host: target.host, port: target.port });
    const reader = new RespReader();
    const expected = target.password !== null ? 2 : 1;
    let answered = 0;
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => done(new Error('Redis did not answer in time.'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once(target.tls ? 'secureConnect' : 'connect', () => {
      if (target.password !== null)
        socket.write(
          encodeCommand(
            target.username
              ? ['AUTH', target.username, target.password]
              : ['AUTH', target.password],
          ),
        );
      socket.write(encodeCommand(['PING']));
    });
    socket.on('data', (chunk: Buffer) => {
      let replies: Reply[];
      try {
        replies = reader.push(chunk);
      } catch {
        return done(
          new Error('Redis answered with something that is not Redis.'),
        );
      }
      for (const reply of replies) {
        answered += 1;
        if (reply instanceof Error)
          return done(
            new Error(
              /NOAUTH|WRONGPASS|invalid password|AUTH/i.test(reply.message)
                ? 'Redis refused the credentials in REDIS_URL.'
                : 'Redis refused the check.',
            ),
          );
        if (answered === expected)
          return reply === 'PONG'
            ? done()
            : done(new Error('Redis did not answer PING with PONG.'));
      }
    });
    // Network errors keep their code (ECONNREFUSED and the rest) so the panel can name them.
    socket.on('error', (error) => done(error));
    socket.on('close', () => done(new Error('Redis closed the connection.')));
  });
}
