import { createServer, type AddressInfo, type Server } from 'net';
import { RespReader, pingRedis } from '../yjs/redis-pubsub';
import { checkConfig } from './config-check';
import { plainFailure, redisTarget } from './service-health';

/** A stand-in for Redis that answers AUTH and PING, or nothing at all when `silent`. */
function fakeRedis(password: string | null, silent = false) {
  const server: Server = createServer((socket) => {
    let authed = password === null;
    const reader = new RespReader();
    socket.on('data', (chunk: Buffer) => {
      if (silent) return;
      for (const reply of reader.push(chunk)) {
        const parts = (reply as Buffer[]).map((part) => part.toString());
        const name = parts[0].toUpperCase();
        if (name === 'AUTH') {
          authed = parts.at(-1) === password;
          socket.write(authed ? '+OK\r\n' : '-WRONGPASS invalid password\r\n');
        } else if (!authed)
          socket.write('-NOAUTH Authentication required.\r\n');
        else if (name === 'PING') socket.write('+PONG\r\n');
      }
    });
  });
  return {
    listen: () =>
      new Promise<number>((done) =>
        server.listen(0, '127.0.0.1', () =>
          done((server.address() as AddressInfo).port),
        ),
      ),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

const within = (ms: number) => AbortSignal.timeout(ms);

describe('the Redis check on the System page', () => {
  it('answers when Redis says PONG, with and without a password', async () => {
    const open = fakeRedis(null);
    const port = await open.listen();
    await expect(
      pingRedis(`redis://127.0.0.1:${port}`, within(2000)),
    ).resolves.toBeUndefined();
    await open.close();
    const locked = fakeRedis('s3cret');
    const lockedPort = await locked.listen();
    await expect(
      pingRedis(`redis://:s3cret@127.0.0.1:${lockedPort}`, within(2000)),
    ).resolves.toBeUndefined();
    await expect(
      pingRedis(`redis://:wrong@127.0.0.1:${lockedPort}`, within(2000)),
    ).rejects.toThrow('Redis refused the credentials in REDIS_URL.');
    await locked.close();
  });

  it('says plainly when nothing listens or nothing answers in time', async () => {
    const gone = fakeRedis(null);
    const port = await gone.listen();
    await gone.close();
    const refused = await pingRedis(
      `redis://127.0.0.1:${port}`,
      within(2000),
    ).catch((error: unknown) => error);
    expect(plainFailure(refused)).toBe('Nothing is listening at that address.');
    const silent = fakeRedis(null, true);
    const silentPort = await silent.listen();
    await expect(
      pingRedis(`redis://127.0.0.1:${silentPort}`, within(200)),
    ).rejects.toThrow('Redis did not answer in time.');
    await silent.close();
  });

  it('never names the host, the port, or the password', () => {
    expect(redisTarget('redis://:hunter2@cache.internal:6380')).toBe('Redis');
    expect(redisTarget('rediss://user:hunter2@cache.internal')).toBe(
      'Redis over TLS',
    );
    expect(redisTarget('http://nope')).toBe('REDIS_URL (not an address)');
  });

  it('lists REDIS_URL as optional on the configuration page, by name only', () => {
    const checks = checkConfig(
      (name) => (name === 'REDIS_URL' ? 'redis://:hunter2@cache' : undefined),
      true,
    );
    const redis = checks.find((check) => check.name === 'REDIS_URL');
    expect(redis).toMatchObject({
      set: true,
      need: 'optional',
      problem: false,
    });
    expect(JSON.stringify(checks)).not.toContain('hunter2');
  });
});
