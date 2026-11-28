import { createServer, type Server, type Socket } from 'net';
import type { AddressInfo } from 'net';
import {
  MAX_REPLY_BYTES,
  RedisCommands,
  RespReader,
  encodeCommand,
  parseRedisUrl,
} from './redis-pubsub';
import { AttemptCounter } from '../common/attempt-counter';
import {
  RedisBus,
  decodeBusMessage,
  encodeBusMessage,
  type BusHeader,
} from './live-bus';

/** A stand-in for Redis that speaks the protocol for AUTH, SUBSCRIBE, and PUBLISH, so the copies' bus is tested over a real socket. */
function fakeRedis(password: string | null) {
  const subscribers = new Map<string, Set<Socket>>();
  const counts = new Map<string, { n: number; until: number }>();
  let silent = false;
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let authed = password === null;
    const reader = new RespReader();
    socket.on('data', (chunk: Buffer) => {
      for (const reply of reader.push(chunk)) {
        const parts = (reply as Buffer[]).map((part) => Buffer.from(part));
        const name = parts[0].toString().toUpperCase();
        commands.push([name, ...parts.slice(1, 2).map((p) => p.toString())]);
        if (name === 'AUTH') {
          authed = parts.at(-1)!.toString() === password;
          socket.write(authed ? '+OK\r\n' : '-WRONGPASS invalid password\r\n');
        } else if (!authed)
          socket.write('-NOAUTH Authentication required.\r\n');
        else if (name === 'SUBSCRIBE') {
          const channel = parts[1].toString();
          if (!subscribers.has(channel)) subscribers.set(channel, new Set());
          subscribers.get(channel)!.add(socket);
          socket.write(
            encodeCommand(['subscribe', channel])
              .toString()
              .replace(/\$9\r\nsubscribe/, '$9\r\nsubscribe'),
          );
        } else if (name === 'EVAL') {
          // The attempt counter's script, done here as Redis would run it: in one step.
          const key = parts[3].toString();
          const max = Number(parts[4].toString());
          const windowMs = Number(parts[5].toString());
          const now = Date.now();
          const entry = counts.get(key);
          const live = entry && entry.until > now ? entry : null;
          if (silent) return;
          if (live && live.n >= max)
            socket.write(`:${-Math.max(1, live.until - now)}\r\n`);
          else {
            counts.set(key, { n: (live?.n ?? 0) + 1, until: now + windowMs });
            socket.write(`:${(live?.n ?? 0) + 1}\r\n`);
          }
        } else if (name === 'DEL') {
          socket.write(`:${counts.delete(parts[1].toString()) ? 1 : 0}\r\n`);
        } else if (name === 'PUBLISH') {
          const channel = parts[1].toString();
          const listeners = subscribers.get(channel) ?? new Set();
          for (const listener of listeners)
            listener.write(encodeCommand(['message', channel, parts[2]]));
          socket.write(`:${listeners.size}\r\n`);
        }
      }
    });
  });
  return {
    commands,
    counts,
    /** Stops answering EVAL, as a Redis that has stalled. */
    stall: (on: boolean) => {
      silent = on;
    },
    listen: () =>
      new Promise<number>((done) =>
        server.listen(0, '127.0.0.1', () =>
          done((server.address() as AddressInfo).port),
        ),
      ),
    dropEveryone: () => sockets.forEach((socket) => socket.destroy()),
    close: () =>
      new Promise<void>((done) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => done());
      }),
  };
}

const until = async (test: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('Timed out.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

describe('the Redis protocol', () => {
  it('reads replies split anywhere, binary bodies included', () => {
    const body = Buffer.from([0, 10, 13, 255, 1]);
    const wire = Buffer.concat([
      Buffer.from('+OK\r\n:3\r\n'),
      encodeCommand(['message', 'axya:live', body]),
      Buffer.from('$-1\r\n-ERR no\r\n'),
    ]);
    const reader = new RespReader();
    const replies: unknown[] = [];
    for (let i = 0; i < wire.length; i += 3)
      replies.push(...reader.push(wire.subarray(i, i + 3)));
    expect(replies[0]).toBe('OK');
    expect(replies[1]).toBe(3);
    expect((replies[2] as Buffer[]).map((part) => Buffer.from(part))).toEqual([
      Buffer.from('message'),
      Buffer.from('axya:live'),
      body,
    ]);
    expect(replies[3]).toBeNull();
    expect(replies[4]).toBeInstanceOf(Error);
  });

  it('reads REDIS_URL, with a password and TLS', () => {
    expect(
      parseRedisUrl('rediss://default:s%40cret@cache.internal:6380'),
    ).toEqual({
      host: 'cache.internal',
      port: 6380,
      tls: true,
      username: 'default',
      password: 's@cret',
    });
    expect(parseRedisUrl('redis://localhost')).toMatchObject({
      port: 6379,
      tls: false,
      password: null,
    });
    expect(() => parseRedisUrl('http://localhost')).toThrow();
  });

  it('carries a header and a binary body between copies unchanged', () => {
    const header: BusHeader = { kind: 'doc-update', panel_id: 'p' };
    const body = new Uint8Array([10, 0, 10, 255]);
    expect(decodeBusMessage(encodeBusMessage('copy-1', header, body))).toEqual({
      from: 'copy-1',
      header,
      body,
    });
    expect(decodeBusMessage(Buffer.from('garbage'))).toBeNull();
  });
});

describe('the bus between copies, through a stand-in Redis', () => {
  it('delivers what one copy publishes to every other copy and not back to itself, after signing in', async () => {
    const redis = fakeRedis('hunter2');
    const port = await redis.listen();
    const url = `redis://:hunter2@127.0.0.1:${port}`;
    const one = new RedisBus(url);
    const two = new RedisBus(url);
    const heardByOne: BusHeader[] = [];
    const heardByTwo: {
      header: BusHeader;
      body: Uint8Array | null;
      from: string;
    }[] = [];
    one.subscribe((header) => heardByOne.push(header));
    two.subscribe((header, body, from) =>
      heardByTwo.push({ header, body, from }),
    );
    await until(
      () =>
        redis.commands.filter(([name]) => name === 'SUBSCRIBE').length === 2,
    );
    one.publish({
      kind: 'chat',
      chat_id: 'c',
      event: { type: 'typing', user_id: 'u', name: 'Emmy Noether' },
    });
    one.publish(
      { kind: 'doc-update', panel_id: 'p' },
      new Uint8Array([1, 2, 3]),
    );
    await until(() => heardByTwo.length === 2);
    expect(heardByTwo[0]).toMatchObject({
      header: { kind: 'chat', chat_id: 'c' },
      from: one.instanceId,
    });
    expect(Array.from(heardByTwo[1].body!)).toEqual([1, 2, 3]);
    expect(heardByOne).toHaveLength(0);
    expect(redis.commands.filter(([name]) => name === 'AUTH')).toHaveLength(4);
    one.close();
    two.close();
    await redis.close();
  });

  it('reconnects and subscribes again when Redis drops the connection', async () => {
    const redis = fakeRedis(null);
    const port = await redis.listen();
    const one = new RedisBus(`redis://127.0.0.1:${port}`);
    const two = new RedisBus(`redis://127.0.0.1:${port}`);
    const heard: BusHeader[] = [];
    two.subscribe((header) => heard.push(header));
    await until(
      () =>
        redis.commands.filter(([name]) => name === 'SUBSCRIBE').length === 2,
    );
    redis.dropEveryone();
    await until(
      () =>
        redis.commands.filter(([name]) => name === 'SUBSCRIBE').length === 4,
      5_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    one.publish({ kind: 'chat-deleted', chat_id: 'c' });
    await until(() => heard.length === 1);
    one.close();
    two.close();
    await redis.close();
  });
});

describe('replies a Redis should never send', () => {
  it('refuses a body longer than any reply the backend asks for, before holding it', () => {
    expect(() =>
      new RespReader().push(Buffer.from(`$${MAX_REPLY_BYTES + 1}\r\n`)),
    ).toThrow();
    expect(() =>
      new RespReader().push(Buffer.from('*99999999999999999999\r\n')),
    ).toThrow();
  });

  it('refuses nesting deeper than any reply, without running out of stack', () => {
    expect(() =>
      new RespReader().push(Buffer.from('*1\r\n'.repeat(100_000))),
    ).toThrow('A reply nests too deep.');
  });

  it('refuses a line that never ends', () => {
    expect(() =>
      new RespReader().push(Buffer.from('+' + 'x'.repeat(70_000))),
    ).toThrow();
  });

  it('reads a long body in small pieces without copying it again for each piece', () => {
    const body = Buffer.alloc(8 * 1024 * 1024, 7);
    const wire = encodeCommand(['message', 'axya:live', body]);
    const reader = new RespReader();
    const concat = jest.spyOn(Buffer, 'concat');
    const replies: unknown[] = [];
    for (let i = 0; i < wire.length; i += 16 * 1024)
      replies.push(...reader.push(wire.subarray(i, i + 16 * 1024)));
    // 512 pieces; the body is put together a handful of times, not once a piece.
    expect(concat.mock.calls.length).toBeLessThan(10);
    concat.mockRestore();
    expect(replies).toHaveLength(1);
    expect(Buffer.from((replies[0] as Buffer[])[2]).equals(body)).toBe(true);
  });
});

describe('counting attempts across copies, through a stand-in Redis', () => {
  it('holds one limit for two copies, and forgets it after a right answer', async () => {
    const redis = fakeRedis('hunter2');
    const port = await redis.listen();
    const url = `redis://:hunter2@127.0.0.1:${port}`;
    const links = [new RedisCommands(url), new RedisCommands(url)];
    const [one, two] = links.map((link) => new AttemptCounter(link));
    await until(
      () => redis.commands.filter(([name]) => name === 'AUTH').length === 2,
    );
    const taken = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? one : two).take('otp:login:a@example.org', 5, 60_000),
      ),
    );
    expect(taken.filter((t) => t.ok)).toHaveLength(5);
    expect(redis.commands.filter(([name]) => name === 'EVAL')).toHaveLength(8);
    // The address never reaches Redis, only its hash.
    expect([...redis.counts.keys()].join()).not.toContain('example.org');
    await two.clear('otp:login:a@example.org');
    expect(await one.take('otp:login:a@example.org', 5, 60_000)).toEqual({
      ok: true,
      count: 1,
    });
    links.forEach((link) => link.close());
    await redis.close();
  });

  it('counts on its own copy while Redis does not answer, and keeps later replies matched to their commands', async () => {
    const redis = fakeRedis(null);
    const port = await redis.listen();
    const link = new RedisCommands(`redis://127.0.0.1:${port}`, 100);
    const counter = new AttemptCounter(link);
    await new Promise((resolve) => setTimeout(resolve, 150));
    redis.stall(true);
    // Unanswered: counted here instead, still to the limit.
    for (let i = 0; i < 3; i++)
      expect((await counter.take('k', 3, 60_000)).ok).toBe(true);
    expect((await counter.take('k', 3, 60_000)).ok).toBe(false);
    redis.stall(false);
    // The stalled commands never got replies; the next one gets its own.
    expect(await counter.take('other', 3, 60_000)).toEqual({
      ok: true,
      count: 1,
    });
    link.close();
    await redis.close();
  });

  it('refuses at once while Redis is down, and the counter falls back', async () => {
    const link = new RedisCommands('redis://127.0.0.1:1', 100);
    await expect(link.command(['PING'])).rejects.toThrow();
    const counter = new AttemptCounter(link);
    expect(await counter.take('k', 1, 60_000)).toEqual({ ok: true, count: 1 });
    expect((await counter.take('k', 1, 60_000)).ok).toBe(false);
    link.close();
  });
});
