import type { ConfigService } from '@nestjs/config';
import { createECDH } from 'crypto';
import type { EmailService, OutgoingMail } from '../common/email/email.service';
import { PlanLimitsService } from '../common/plan-limits.service';
import { TRASH_MS } from '../common/access/trash';
import { NotificationDelivery } from './notification-delivery.service';
import {
  NotificationTriggers,
  localDay,
  overlaps,
  type Presence,
} from './notification-triggers.service';
import { NotificationsService } from './notifications.service';
import { NotificationStream } from './notification-stream.service';
import {
  notificationStore,
  type Person,
} from './notification-store.testing-spec';
import { readUnsubscribe, signUnsubscribe } from './unsubscribe-token';
import { b64url } from './web-push';

const noether: Person = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'noether@example.org',
  username: 'noether',
  full_name: 'Emmy Noether',
};
const gauss: Person = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'gauss@example.org',
  username: 'gauss',
  full_name: 'Carl Friedrich Gauss',
};
const riemann: Person = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'riemann@example.org',
  username: 'riemann',
  full_name: 'Bernhard Riemann',
};
const kovalevskaya: Person = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'kovalevskaya@example.org',
  username: 'kovalevskaya',
  full_name: 'Sofia Kovalevskaya',
};
const poincare: Person = {
  id: '55555555-5555-4555-8555-555555555555',
  email: 'poincare@example.org',
  username: 'poincare',
  full_name: 'Henri Poincaré',
};
const CHAT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = 'a test secret for signing unsubscribe links';
const anyDate: unknown = expect.any(Date);

/** A shared chat in a project: Noether owns the chat and the project, Gauss is a participant, Riemann an active member, Kovalevskaya an inactive one (not returned by the query, which asks for active members). */
const sharedChat = {
  title: 'Invariant theory notes',
  created_by: noether.id,
  project_id: PROJECT,
  participants: [{ user_id: gauss.id }],
  project: { created_by: noether.id, members: [{ user_id: riemann.id }] },
};

function setup(
  options: {
    present?: string[];
    visible?: (row: Record<string, unknown>, userId: string) => boolean;
  } = {},
) {
  const store = notificationStore(
    [noether, gauss, riemann, kovalevskaya, poincare],
    {
      visible: options.visible ?? (() => true),
    },
  );
  const stream = new NotificationStream(store.prisma);
  const published: { userId: string; event: Record<string, unknown> }[] = [];
  jest.spyOn(stream, 'publish').mockImplementation((userId, event) => {
    published.push({ userId, event });
  });
  const service = new NotificationsService(store.prisma, stream);
  const presence: Presence = {
    peopleIn: () => (options.present ?? []).map((user_id) => ({ user_id })),
  };
  const triggers = new NotificationTriggers(store.prisma, service, presence);
  const email = {
    send: jest.fn<Promise<boolean>, [OutgoingMail]>().mockResolvedValue(true),
  };
  const config = {
    get: (name: string) =>
      name === 'JWT_SECRET' ? SECRET : name === 'NODE_ENV' ? 'test' : undefined,
  } as unknown as ConfigService;
  const delivery = new NotificationDelivery(
    store.prisma,
    email as unknown as EmailService,
    service,
    triggers,
    config,
  );
  const pushed: string[] = [];
  service.pusher = { push: (row) => (pushed.push(row.id), Promise.resolve()) };
  store.mock.chat.findFirst.mockResolvedValue(sharedChat);
  store.mock.user.findMany.mockImplementation(
    ({
      where,
    }: {
      where: { id: { in: string[] }; username: { in: string[] } };
    }) =>
      Promise.resolve(
        [noether, gauss, riemann, kovalevskaya, poincare].filter(
          (person) =>
            where.id.in.includes(person.id) &&
            where.username.in.includes(person.username.toLowerCase()),
        ),
      ),
  );
  return {
    store,
    service,
    triggers,
    delivery,
    email,
    published,
    pushed,
    stream,
  };
}

const rowsFor = (store: ReturnType<typeof notificationStore>, userId: string) =>
  store.notifications.rows.filter((row) => row.user_id === userId);

describe('raising: messages and mentions', () => {
  it('tells everyone who can read the chat except the writer, and nobody else', async () => {
    const { store, triggers, published } = setup();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'The ring of invariants is finitely generated.',
    });
    expect(rowsFor(store, noether.id)).toHaveLength(0);
    expect(rowsFor(store, gauss.id)).toHaveLength(1);
    expect(rowsFor(store, riemann.id)).toHaveLength(1);
    expect(rowsFor(store, kovalevskaya.id)).toHaveLength(0);
    expect(rowsFor(store, poincare.id)).toHaveLength(0);
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      kind: 'chat.message',
      category: 'messages',
      title: 'wrote in “Invariant theory notes”',
      excerpt: 'The ring of invariants is finitely generated.',
      link: `/chat/${CHAT}?message=m1`,
      chat_id: CHAT,
      actor_id: noether.id,
    });
    expect(published.map((entry) => entry.userId).sort()).toEqual(
      [gauss.id, riemann.id].sort(),
    );
    expect(published[0].event).toMatchObject({
      type: 'notification',
      unread: 1,
    });
  });

  it('leaves out whoever has the chat open', async () => {
    const { store, triggers } = setup({ present: [gauss.id] });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'Hello',
    });
    expect(rowsFor(store, gauss.id)).toHaveLength(0);
    expect(rowsFor(store, riemann.id)).toHaveLength(1);
  });

  it('raises a mention, ranked above a message, for the person named, and a plain message for the rest', async () => {
    const { store, triggers, service } = setup();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm0',
      actorId: noether.id,
      content: 'First a plain message.',
    });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content:
        '@Gauss could you check the second lemma? Write to gauss@example.org or see `@riemann`.',
    });
    const mention = rowsFor(store, gauss.id).find(
      (row) => row.kind === 'chat.mention',
    );
    expect(mention).toMatchObject({
      title: 'mentioned you in “Invariant theory notes”',
      rank: 3,
    });
    expect(rowsFor(store, riemann.id).map((row) => row.kind)).toEqual([
      'chat.message',
    ]);
    const list = await service.list(gauss.id);
    expect(list.items.map((item) => item.kind)).toEqual([
      'chat.mention',
      'chat.message',
    ]);
  });

  it('groups messages in one chat into one row while it is unread, then starts a new one', async () => {
    const { store, triggers, service } = setup();
    for (let i = 0; i < 20; i++)
      await triggers.messageSent({
        chatId: CHAT,
        messageId: `m${i}`,
        actorId: noether.id,
        content: `Message ${i}`,
      });
    const rows = rowsFor(store, gauss.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      count: 20,
      title: 'wrote 20 messages in “Invariant theory notes”',
      excerpt: 'Message 19',
      link: `/chat/${CHAT}?message=m19`,
    });
    store.mock.chat.findFirst.mockResolvedValue({
      ...sharedChat,
      participants: [{ user_id: gauss.id }, { user_id: poincare.id }],
    });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'p1',
      actorId: poincare.id,
      content: 'And mine.',
    });
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      count: 21,
      actor_id: poincare.id,
      title: 'and 1 other wrote 21 messages in “Invariant theory notes”',
    });
    await service.markRead(gauss.id, rows[0].id as string, true);
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm99',
      actorId: noether.id,
      content: 'After you read.',
    });
    expect(rowsFor(store, gauss.id)).toHaveLength(2);
  });

  it('raises nothing about a chat in the trash (the query leaves it out) or a muted chat or project', async () => {
    const { store, triggers, service } = setup();
    store.mock.chat.findFirst.mockResolvedValueOnce(null);
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    expect(store.notifications.rows).toHaveLength(0);
    store.mock.chat.findUnique.mockResolvedValue({
      id: CHAT,
      created_by: noether.id,
      project_id: PROJECT,
      deleted_at: null,
      participants: [{ id: 'p' }],
      project: { created_by: noether.id, deleted_at: null, members: [] },
    });
    await service.mute(gauss.id, 'chat', CHAT, true);
    store.mutes.rows.push({
      id: 'm',
      user_id: riemann.id,
      chat_id: null,
      project_id: PROJECT,
      created_at: new Date(),
    });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm2',
      actorId: noether.id,
      content: 'x',
    });
    expect(rowsFor(store, gauss.id)).toHaveLength(0);
    expect(rowsFor(store, riemann.id)).toHaveLength(0);
  });

  it('never fails the action: a database error is logged and dropped', async () => {
    const { store, triggers } = setup();
    store.mock.chat.findFirst.mockRejectedValueOnce(
      new Error('connection lost'),
    );
    await expect(
      triggers.messageSent({
        chatId: CHAT,
        messageId: 'm1',
        actorId: noether.id,
        content: 'x',
      }),
    ).resolves.toBeUndefined();
  });
});

describe('preferences', () => {
  it('keeps a category out of the app but still mails it, and raises nothing when every channel is off', async () => {
    const { store, triggers, service } = setup();
    await service.updateSettings(gauss.id, {
      channels: { messages: { in_app: false } },
    });
    await service.updateSettings(riemann.id, {
      channels: { messages: { in_app: false, email: false, push: false } },
    });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      rank: -1,
      dismissed_at: anyDate,
      email_due_at: anyDate,
    });
    expect((await service.list(gauss.id)).items).toHaveLength(0);
    expect(rowsFor(store, riemann.id)).toHaveLength(0);
  });

  it('refuses to turn security off, unknown categories and channels, and half a quiet window', async () => {
    const { service } = setup();
    await expect(
      service.updateSettings(gauss.id, {
        channels: { security: { email: false } },
      }),
    ).rejects.toThrow('cannot be turned off');
    await expect(
      service.updateSettings(gauss.id, {
        channels: { gossip: { email: false } },
      }),
    ).rejects.toThrow('no notification category');
    await expect(
      service.updateSettings(gauss.id, {
        channels: { messages: { fax: true } },
      }),
    ).rejects.toThrow('no channel');
    await expect(
      service.updateSettings(gauss.id, { quiet_start: 22 * 60 }),
    ).rejects.toThrow('both a start and an end');
    await expect(
      service.updateSettings(gauss.id, { time_zone: 'Mars/Olympus' }),
    ).rejects.toThrow('time zone');
    const settings = await service.updateSettings(gauss.id, {
      quiet_start: 22 * 60,
      quiet_end: 7 * 60,
      time_zone: 'Asia/Tokyo',
      digest: 'daily',
    });
    expect(settings.quiet).toEqual({ start: 1320, end: 420 });
    expect(settings.categories.find((c) => c.id === 'security')).toMatchObject({
      locked: true,
      channels: { in_app: true, email: true, push: true },
    });
  });

  it('pushes at once, but not inside quiet hours, except a security notice', async () => {
    const { triggers, service, pushed, store } = setup();
    await service.updateSettings(gauss.id, {
      channels: { messages: { push: true } },
    });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    expect(pushed).toHaveLength(1);
    // Quiet all day except one minute, in Tokyo.
    const now = new Date();
    const tokyo =
      Number(
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Tokyo',
          hour: 'numeric',
          hourCycle: 'h23',
        }).format(now),
      ) *
        60 +
      now.getUTCMinutes();
    await service.updateSettings(gauss.id, {
      quiet_start: tokyo,
      quiet_end: (tokyo + 1439) % 1440,
      time_zone: 'Asia/Tokyo',
    });
    await service.markRead(
      gauss.id,
      rowsFor(store, gauss.id)[0].id as string,
      true,
    );
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm2',
      actorId: noether.id,
      content: 'y',
    });
    expect(pushed).toHaveLength(1);
    await triggers.sessionsEnded({ userId: gauss.id, count: 2 });
    expect(pushed).toHaveLength(2);
  });
});

describe('the list and its routes, for the person only', () => {
  it('refuses another person’s row with 404, for reading and dismissing', async () => {
    const { triggers, service, store } = setup();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    const id = rowsFor(store, gauss.id)[0].id as string;
    await expect(service.markRead(riemann.id, id, true)).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.dismiss(riemann.id, id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.markRead(gauss.id, id, true)).resolves.toMatchObject({
      read: true,
      unread: 0,
    });
    await expect(service.dismiss(gauss.id, id)).resolves.toMatchObject({ id });
    expect((await service.list(gauss.id)).items).toHaveLength(0);
  });

  it('hides a row whose chat the person can no longer see, and counts it out of unread', async () => {
    let allowed = true;
    const { triggers, service } = setup({ visible: () => allowed });
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    expect(await service.unreadCount(gauss.id)).toBe(1);
    allowed = false;
    expect(await service.unreadCount(gauss.id)).toBe(0);
    expect((await service.list(gauss.id)).items).toHaveLength(0);
  });

  it('reads a page at a time, unread first, filtered by category', async () => {
    const { triggers, service } = setup();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    await triggers.sessionsEnded({ userId: gauss.id, count: 1 });
    const first = await service.list(gauss.id, { limit: 1 });
    expect(first.items[0].kind).toBe('security.sessions_ended');
    expect(first.next_offset).toBe(1);
    const second = await service.list(gauss.id, { limit: 1, offset: 1 });
    expect(second.items[0].kind).toBe('chat.message');
    expect(second.next_offset).toBeNull();
    expect(
      (await service.list(gauss.id, { category: 'security' })).items,
    ).toHaveLength(1);
    await expect(
      service.list(gauss.id, { category: 'nonsense' }),
    ).rejects.toMatchObject({ status: 400 });
    await service.readAll(gauss.id);
    expect(await service.unreadCount(gauss.id)).toBe(0);
  });
});

describe('mail', () => {
  const dueNow = (store: ReturnType<typeof notificationStore>) => {
    for (const row of store.notifications.rows)
      if (row.email_due_at) row.email_due_at = new Date(Date.now() - 1000);
  };

  it('sends nothing outside production, whatever is due', async () => {
    const { triggers, delivery, email, store } = setup();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    dueNow(store);
    delivery.external = false;
    await delivery.sendDueMail();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('mails one row as itself with a one-click unsubscribe, and several as one digest', async () => {
    const { triggers, delivery, email, store } = setup();
    delivery.external = true;
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'The Hilbert basis theorem.',
    });
    dueNow(store);
    await delivery.sendDueMail();
    expect(email.send).toHaveBeenCalledTimes(2);
    const mail = email.send.mock.calls.find(
      ([m]) => m.to === gauss.email,
    )![0] as { subject: string; text: string; headers: Record<string, string> };
    expect(mail.subject).toBe('Emmy Noether wrote in “Invariant theory notes”');
    expect(mail.text).toContain('The Hilbert basis theorem.');
    expect(mail.headers['List-Unsubscribe-Post']).toBe(
      'List-Unsubscribe=One-Click',
    );
    const token = decodeURIComponent(
      /token=([^>]+)>/.exec(mail.headers['List-Unsubscribe'])![1],
    );
    expect(readUnsubscribe(SECRET, token)).toMatchObject({
      ok: true,
      claims: { u: gauss.id, c: 'messages' },
    });
    email.send.mockClear();
    await triggers.sessionsEnded({ userId: gauss.id, count: 1 });
    await triggers.planCounted({
      userId: gauss.id,
      measure: 'messages',
      limit: 10,
      refused: true,
    });
    dueNow(store);
    await delivery.sendDueMail();
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0]).toMatchObject({
      to: gauss.email,
      subject: '2 things happened in Axya',
    });
  });

  it('does not mail a row read in the app, one not yet due, one about a chat no longer visible, or a category turned off since', async () => {
    let allowed = true;
    const { triggers, delivery, email, store, service } = setup({
      visible: (row) => allowed || row.chat_id === null,
    });
    delivery.external = true;
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    await service.markRead(
      gauss.id,
      rowsFor(store, gauss.id)[0].id as string,
      true,
    );
    await delivery.sendDueMail();
    expect(email.send).not.toHaveBeenCalled();
    dueNow(store);
    allowed = false;
    await delivery.sendDueMail();
    expect(email.send).not.toHaveBeenCalled();
    allowed = true;
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm2',
      actorId: noether.id,
      content: 'x',
    });
    await service.updateSettings(riemann.id, {
      channels: { messages: { email: false } },
    });
    dueNow(store);
    await delivery.sendDueMail();
    expect(email.send.mock.calls.map(([m]) => m.to)).toEqual([gauss.email]);
  });

  it('claims each row once, so a second run (or a second copy) mails nothing again', async () => {
    const { triggers, delivery, email, store } = setup();
    delivery.external = true;
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    dueNow(store);
    await delivery.sendDueMail();
    await delivery.sendDueMail();
    expect(email.send).toHaveBeenCalledTimes(2);
  });
});

describe('unsubscribe links', () => {
  it('turns that category’s mail off with one press, and works once', async () => {
    const { service, store } = setup();
    const settings = store.settings;
    const token = signUnsubscribe(SECRET, gauss.id, 'messages');
    const check = readUnsubscribe(SECRET, token);
    if (!check.ok) throw new Error('expected a valid token');
    await expect(service.unsubscribe(check.claims)).resolves.toMatchObject({
      unsubscribed: true,
      already: false,
    });
    expect(
      (await service.settings(gauss.id)).categories.find(
        (c) => c.id === 'messages',
      )!.channels.email,
    ).toBe(false);
    await expect(service.unsubscribe(check.claims)).resolves.toMatchObject({
      already: true,
    });
    await service.updateSettings(gauss.id, {
      channels: { messages: { email: true } },
    });
    await expect(service.unsubscribe(check.claims)).rejects.toMatchObject({
      status: 409,
    });
    expect(settings.rows).toHaveLength(1);
  });

  it('refuses a forged, altered, expired, or security token', () => {
    const token = signUnsubscribe(SECRET, gauss.id, 'messages');
    expect(readUnsubscribe('another secret', token)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    const [body, mac] = token.split('.');
    const altered = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body, 'base64url').toString()),
        u: riemann.id,
      }),
    ).toString('base64url');
    expect(readUnsubscribe(SECRET, `${altered}.${mac}`)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(readUnsubscribe(SECRET, 'nonsense')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(
      readUnsubscribe(SECRET, token, Date.now() + 91 * 86_400_000),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(
      readUnsubscribe(SECRET, signUnsubscribe(SECRET, gauss.id, 'security')),
    ).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('push delivery', () => {
  const browser = createECDH('prime256v1');
  browser.generateKeys();
  const server = createECDH('prime256v1');
  server.generateKeys();
  const vapid = {
    publicKey: b64url(server.getPublicKey()),
    privateKey: b64url(server.getPrivateKey()),
    subject: 'mailto:hi@axya.org',
  };
  const subscription = (
    endpoint: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id: endpoint,
    user_id: gauss.id,
    endpoint,
    p256dh: b64url(browser.getPublicKey()),
    auth: b64url(Buffer.alloc(16, 3)),
    failures: 0,
    expires_at: null,
    created_at: new Date(),
    ...extra,
  });

  it('sends to each browser, removes one the push service says is gone, and counts failures until it removes that one too', async () => {
    const { triggers, delivery, store, service } = setup();
    service.pusher = null;
    delivery.vapid = vapid;
    delivery.external = true;
    store.subscriptions.rows.push(
      subscription('https://push.example.com/ok'),
      subscription('https://push.example.com/gone'),
      subscription('https://push.example.com/flaky', { failures: 4 }),
      subscription('https://push.example.com/old', {
        expires_at: new Date(Date.now() - 1000),
      }),
    );
    const status: Record<string, number> = {
      ok: 201,
      gone: 410,
      flaky: 503,
      old: 201,
    };
    const fetcher = jest.fn((url: string) =>
      Promise.resolve({ status: status[url.split('/').pop()!] }),
    );
    delivery.fetcher = fetcher as unknown as typeof fetch;
    await triggers.sessionsEnded({ userId: gauss.id, count: 1 });
    await delivery.push({
      id: rowsFor(store, gauss.id)[0].id as string,
      user_id: gauss.id,
    });
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([
      'https://push.example.com/flaky',
      'https://push.example.com/gone',
      'https://push.example.com/ok',
    ]);
    expect(store.subscriptions.rows.map((row) => row.endpoint)).toEqual([
      'https://push.example.com/ok',
    ]);
    expect(store.subscriptions.rows[0].last_success_at).toBeInstanceOf(Date);
  });

  it('sends nothing outside production, and nothing about a row the person can no longer see', async () => {
    let allowed = true;
    const { triggers, delivery, store, service } = setup({
      visible: () => allowed,
    });
    service.pusher = null;
    delivery.vapid = vapid;
    store.subscriptions.rows.push(subscription('https://push.example.com/ok'));
    const fetcher = jest.fn().mockResolvedValue({ status: 201 });
    delivery.fetcher = fetcher;
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    const id = rowsFor(store, gauss.id)[0].id as string;
    delivery.external = false;
    await delivery.push({ id, user_id: gauss.id });
    expect(fetcher).not.toHaveBeenCalled();
    delivery.external = true;
    allowed = false;
    await delivery.push({ id, user_id: gauss.id });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('stores a browser’s subscription, refuses a private address, and keeps at most ten', async () => {
    const { service, store } = setup();
    const old = process.env.VAPID_PUBLIC_KEY;
    const oldPrivate = process.env.VAPID_PRIVATE_KEY;
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    try {
      const keys = {
        p256dh: b64url(browser.getPublicKey()),
        auth: b64url(Buffer.alloc(16, 1)),
      };
      await expect(
        service.subscribe(
          gauss.id,
          { endpoint: 'https://127.0.0.1/x', ...keys },
          null,
        ),
      ).rejects.toMatchObject({ status: 400 });
      for (let i = 0; i < 12; i++)
        await service.subscribe(
          gauss.id,
          { endpoint: `https://push.example.com/${i}`, ...keys },
          'Firefox',
        );
      expect(store.subscriptions.rows).toHaveLength(10);
      await service.unsubscribePush(riemann.id, 'https://push.example.com/11');
      expect(store.subscriptions.rows).toHaveLength(10);
    } finally {
      process.env.VAPID_PUBLIC_KEY = old;
      process.env.VAPID_PRIVATE_KEY = oldPrivate;
    }
  });
});

describe('the other triggers', () => {
  it('raises near and at a plan limit once a month each, from the counting hook', async () => {
    const { triggers, store } = setup();
    triggers.onModuleInit();
    try {
      store.mock.planUsage.findUnique.mockResolvedValue({ used: 7 });
      await triggers.planCounted({
        userId: gauss.id,
        measure: 'messages',
        limit: 10,
        refused: false,
      });
      store.mock.planUsage.findUnique.mockResolvedValue({ used: 8 });
      await triggers.planCounted({
        userId: gauss.id,
        measure: 'messages',
        limit: 10,
        refused: false,
      });
      await triggers.planCounted({
        userId: gauss.id,
        measure: 'messages',
        limit: 10,
        refused: false,
      });
      store.mock.planUsage.findUnique.mockResolvedValue({ used: 10 });
      await triggers.planCounted({
        userId: gauss.id,
        measure: 'messages',
        limit: 10,
        refused: true,
      });
      await triggers.planCounted({
        userId: gauss.id,
        measure: 'messages',
        limit: 10,
        refused: true,
      });
      expect(rowsFor(store, gauss.id).map((row) => row.kind)).toEqual([
        'plan.near',
        'plan.reached',
      ]);
      expect(rowsFor(store, gauss.id)[1].title).toBe(
        'You have used all 10 messages of your plan this month',
      );
      expect(PlanLimitsService.observer).not.toBeNull();
    } finally {
      triggers.onModuleDestroy();
    }
    expect(PlanLimitsService.observer).toBeNull();
  });

  it('tells whoever trashed something, once, when it leaves within three days', async () => {
    const { triggers, store } = setup();
    const now = new Date();
    const soon = new Date(now.getTime() - TRASH_MS + 2 * 86_400_000);
    store.mock.chat.findMany.mockResolvedValue([
      { id: CHAT, title: 'Old drafts', deleted_at: soon, deleted_by: gauss.id },
    ]);
    store.mock.project.findMany.mockResolvedValue([]);
    store.mock.panel.findMany.mockResolvedValue([]);
    store.mock.pDF.findMany.mockResolvedValue([]);
    expect(await triggers.trashExpiring(now)).toBe(1);
    expect(await triggers.trashExpiring(now)).toBe(0);
    // Restored and trashed again: its new notice takes the unread old row's place rather than adding a second.
    const again = new Date(soon.getTime() + 60_000);
    store.mock.chat.findMany.mockResolvedValue([
      {
        id: CHAT,
        title: 'Old drafts',
        deleted_at: again,
        deleted_by: gauss.id,
      },
    ]);
    expect(await triggers.trashExpiring(now)).toBe(1);
    expect(await triggers.trashExpiring(now)).toBe(0);
    expect(rowsFor(store, gauss.id)).toHaveLength(1);
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      kind: 'trash.expiring',
      title: 'The chat “Old drafts” will be deleted for good in 3 days',
      link: '/trash',
      chat_id: null,
    });
  });

  it('reminds each person with cards due once a day, after 8:00 where they are', async () => {
    const { triggers, store } = setup();
    store.mock.flashcard.groupBy.mockResolvedValue([
      { user_id: gauss.id, _count: { _all: 3 } },
      { user_id: riemann.id, _count: { _all: 1 } },
    ]);
    // Riemann reads his notifications in Tokyo, where 5:00 UTC is already 14:00; Gauss in UTC, where it is not yet 8:00.
    store.settings.rows.push({ user_id: riemann.id, time_zone: 'Asia/Tokyo' });
    const night = new Date('2026-11-30T05:00:00Z');
    expect(await triggers.cardsDue(night)).toBe(1);
    expect(rowsFor(store, riemann.id)[0]).toMatchObject({
      kind: 'cards.due',
      title: '1 card is due for review',
      link: '/cards',
    });
    expect(rowsFor(store, gauss.id)).toHaveLength(0);
    // The next sweep the same day raises nothing new; Gauss's morning comes.
    expect(await triggers.cardsDue(night)).toBe(0);
    const morning = new Date('2026-11-30T09:00:00Z');
    expect(await triggers.cardsDue(morning)).toBe(1);
    expect(rowsFor(store, gauss.id)[0].title).toBe(
      '3 cards are due for review',
    );
    // A new day replaces the unread reminder instead of adding one.
    expect(await triggers.cardsDue(new Date('2026-12-01T09:00:00Z'))).toBe(2);
    expect(rowsFor(store, gauss.id)).toHaveLength(1);
    store.mock.flashcard.groupBy.mockResolvedValue([]);
    expect(await triggers.cardsDue(morning)).toBe(0);
  });

  it('reads the day and hour in a time zone, and an unknown zone as UTC', () => {
    const at = new Date('2026-11-29T23:30:00Z');
    expect(localDay(at, 'Asia/Tokyo')).toEqual({ date: '2026-11-30', hour: 8 });
    expect(localDay(at, 'Not/AZone')).toEqual({ date: '2026-11-29', hour: 23 });
  });

  it('tells whoever brought a paper in that it was read, unless they are watching its chat', async () => {
    const pdf = {
      chat_id: CHAT,
      file_name: 'Hilbert 1890.pdf',
      uploaded_by: gauss.id,
      total_pages: 42,
      text_error: null,
      text_notice: null,
      chat: { project_id: PROJECT },
    };
    const watching = setup({ present: [gauss.id] });
    watching.store.mock.pDF.findFirst.mockResolvedValue(pdf);
    await watching.triggers.paperRead({ pdfId: 'p1', ok: true });
    expect(watching.store.notifications.rows).toHaveLength(0);
    const away = setup();
    away.store.mock.pDF.findFirst.mockResolvedValue(pdf);
    await away.triggers.paperRead({ pdfId: 'p1', ok: true });
    expect(rowsFor(away.store, gauss.id)[0]).toMatchObject({
      kind: 'paper.ready',
      title: '“Hilbert 1890” is read: 42 pages, and answers can cite it',
      pdf_id: 'p1',
      link: `/chat/${CHAT}?pdf=p1`,
    });
  });

  it('tells whoever asked for a long read of a linked source that it ended, unless they are watching its chat', async () => {
    const read = {
      userId: gauss.id,
      sourceId: 's1',
      chatId: CHAT,
      projectId: null,
      title: 'euler/basel-problem',
      files: 7,
      ok: true,
    };
    const watching = setup({ present: [gauss.id] });
    await watching.triggers.sourceRead(read);
    expect(watching.store.notifications.rows).toHaveLength(0);
    const away = setup();
    await away.triggers.sourceRead(read);
    expect(rowsFor(away.store, gauss.id)[0]).toMatchObject({
      kind: 'source.ready',
      category: 'papers',
      title: '“euler/basel-problem” is read: 7 files, and answers can cite it',
      link: `/chat/${CHAT}`,
    });
    // A project has no one watching it: the person is told, and led to the project.
    const project = setup({ present: [gauss.id] });
    await project.triggers.sourceRead({
      ...read,
      chatId: null,
      projectId: PROJECT,
      ok: false,
      error: 'GitHub is not answering right now.',
    });
    expect(rowsFor(project.store, gauss.id)[0]).toMatchObject({
      kind: 'source.failed',
      title: '“euler/basel-problem” could not be read',
      excerpt: 'GitHub is not answering right now.',
      link: `/project/${PROJECT}`,
    });
  });

  it('tells whoever added a recording that it is transcribed, or could not be, unless they are watching the chat', async () => {
    const recording = {
      chat_id: CHAT,
      title: 'Seminar on boundary terms',
      kind: 'audio',
      created_by: gauss.id,
      duration_ms: 47 * 60_000,
      error: 'Transcription is unavailable right now',
      chat: { project_id: PROJECT },
    };
    const watching = setup({ present: [gauss.id] });
    watching.store.mock.recording.findFirst.mockResolvedValue(recording);
    await watching.triggers.recordingRead({ recordingId: 'r1', ok: true });
    expect(watching.store.notifications.rows).toHaveLength(0);
    const away = setup();
    away.store.mock.recording.findFirst.mockResolvedValue(recording);
    await away.triggers.recordingRead({ recordingId: 'r1', ok: true });
    expect(rowsFor(away.store, gauss.id)[0]).toMatchObject({
      kind: 'recording.ready',
      category: 'papers',
      title:
        '“Seminar on boundary terms” is transcribed: 47 minutes, and answers can cite it',
      recording_id: 'r1',
      link: `/chat/${CHAT}?panel=media&rec=r1`,
    });
    const failed = setup();
    failed.store.mock.recording.findFirst.mockResolvedValue(recording);
    await failed.triggers.recordingRead({ recordingId: 'r1', ok: false });
    expect(rowsFor(failed.store, gauss.id)[0]).toMatchObject({
      kind: 'recording.failed',
      title: '“Seminar on boundary terms” could not be transcribed',
      excerpt: 'Transcription is unavailable right now',
    });
    // A recording in the trash tells nobody.
    expect(
      (
        away.store.mock.recording.findFirst.mock.calls[0] as [
          { where: Record<string, unknown> },
        ]
      )[0].where,
    ).toMatchObject({ id: 'r1', deleted_at: null });
  });

  it('tells the author of a covered highlight about a comment or a reply, and nobody whose highlight it misses', async () => {
    const { triggers, store } = setup();
    store.mock.pDFHighlight.findUnique.mockResolvedValue({
      id: 'h-new',
      pdf_id: 'p1',
      page_number: 3,
      note: 'Is this where Noether’s argument starts?',
      rects: [{ x: 10, y: 10, width: 30, height: 5 }],
      bounding_box: null,
      pdf: {
        chat_id: CHAT,
        file_name: 'Hilbert 1890.pdf',
        is_active: true,
        deleted_at: null,
      },
    });
    store.mock.pDFHighlight.findMany.mockResolvedValue([
      {
        id: 'h1',
        created_by: gauss.id,
        is_comment: false,
        rects: [{ x: 20, y: 12, width: 10, height: 2 }],
        bounding_box: null,
      },
      {
        id: 'h2',
        created_by: riemann.id,
        is_comment: true,
        rects: [{ x: 35, y: 14, width: 10, height: 2 }],
        bounding_box: null,
      },
      {
        id: 'h3',
        created_by: kovalevskaya.id,
        is_comment: true,
        rects: [{ x: 60, y: 60, width: 10, height: 2 }],
        bounding_box: null,
      },
    ]);
    store.mock.chat.findUnique.mockResolvedValue({
      id: CHAT,
      created_by: noether.id,
      project_id: null,
      deleted_at: null,
      participants: [{ id: 'x' }],
      project: null,
    });
    await triggers.highlightCommented({
      highlightId: 'h-new',
      actorId: noether.id,
    });
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      kind: 'pdf.comment',
      link: `/chat/${CHAT}?pdf=p1&page=3`,
    });
    expect(rowsFor(store, riemann.id)[0]).toMatchObject({
      kind: 'pdf.reply',
      category: 'comments',
    });
    expect(rowsFor(store, kovalevskaya.id)).toHaveLength(0);
    expect(
      overlaps(
        [{ x: 0, y: 0, width: 1, height: 1 }],
        [{ x: 1, y: 1, width: 1, height: 1 }],
      ),
    ).toBe(false);
  });

  it('tells an invited account in the app without mailing it twice, and nobody for an unknown address', async () => {
    const { triggers, store } = setup();
    store.mock.project.findFirst.mockResolvedValue({
      title: 'Invariant theory notes',
    });
    store.mock.user.findUnique.mockImplementation(
      ({ where }: { where: { email?: string; id?: string } }) =>
        Promise.resolve(
          [noether, gauss, riemann, kovalevskaya, poincare].find((p) =>
            where.email ? p.email === where.email : p.id === where.id,
          ) ?? null,
        ),
    );
    await triggers.invited({
      type: 'project',
      resourceId: PROJECT,
      email: poincare.email,
      actorId: noether.id,
      link: '/invite?token=abc',
    });
    await triggers.invited({
      type: 'project',
      resourceId: PROJECT,
      email: 'nobody@example.org',
      actorId: noether.id,
      link: '/invite?token=def',
    });
    expect(store.notifications.rows).toHaveLength(1);
    expect(rowsFor(store, poincare.id)[0]).toMatchObject({
      kind: 'project.invited',
      email_due_at: null,
      link: '/invite?token=abc',
    });
  });

  it('tells about a sign-in only from a browser the account has not used before', async () => {
    const { triggers, store } = setup();
    store.mock.refreshToken.count
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(1);
    await triggers.signedIn({
      userId: gauss.id,
      userAgent: 'Firefox',
      ip: '192.0.2.1',
      browser: 'Firefox',
      os: 'Linux',
    });
    expect(store.notifications.rows).toHaveLength(0);
    await triggers.signedIn({
      userId: gauss.id,
      userAgent: 'Safari',
      ip: '192.0.2.1',
      browser: 'Safari',
      os: 'macOS',
    });
    expect(rowsFor(store, gauss.id)[0]).toMatchObject({
      kind: 'security.sign_in',
      title: 'New sign-in to your account from Safari on macOS',
      email_due_at: anyDate,
    });
  });

  it('raises nothing for a suspended account but its suspension notice', async () => {
    const { triggers, store } = setup();
    store.users.rows.find((row) => row.id === gauss.id)!.suspended_at =
      new Date();
    await triggers.messageSent({
      chatId: CHAT,
      messageId: 'm1',
      actorId: noether.id,
      content: 'x',
    });
    await triggers.sessionsEnded({ userId: gauss.id, count: 3 });
    await triggers.suspended({ userId: gauss.id });
    expect(rowsFor(store, gauss.id).map((row) => row.kind)).toEqual([
      'security.suspended',
    ]);
  });
});

describe('the live stream', () => {
  function fakeResponse() {
    const handlers: Record<string, () => void> = {};
    const res: {
      written: string[];
      writableEnded: boolean;
      status: jest.Mock;
      setHeader: jest.Mock;
      flushHeaders: jest.Mock;
      write: jest.Mock;
      end: jest.Mock;
      on: jest.Mock;
    } = {
      written: [] as string[],
      writableEnded: false,
      status: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn((chunk: string) => res.written.push(chunk)),
      end: jest.fn(() => {
        res.writableEnded = true;
        handlers.close?.();
      }),
      on: jest.fn(
        (event: string, handler: () => void) => (handlers[event] = handler),
      ),
    };
    return res;
  }

  it('reaches every open stream of the person, nobody else’s, and closes a session’s streams when it ends', () => {
    const store = notificationStore([gauss, riemann]);
    const stream = new NotificationStream(store.prisma);
    const a = fakeResponse();
    const b = fakeResponse();
    const other = fakeResponse();
    stream.open(
      a as never,
      { userId: gauss.id, sessionId: 's1', expiresAt: null },
      { type: 'hello', unread: 0 },
    );
    stream.open(
      b as never,
      { userId: gauss.id, sessionId: 's2', expiresAt: null },
      { type: 'hello', unread: 0 },
    );
    stream.open(
      other as never,
      { userId: riemann.id, sessionId: 's3', expiresAt: null },
      { type: 'hello', unread: 0 },
    );
    stream.publish(gauss.id, { type: 'notification', unread: 1 });
    expect(a.written.join('')).toContain('event: notification');
    expect(b.written.join('')).toContain('event: notification');
    expect(other.written.join('')).not.toContain('event: notification');
    stream.closeFor(gauss.id, 'session_ended', 's1');
    expect(a.end).toHaveBeenCalled();
    expect(b.end).not.toHaveBeenCalled();
    expect(stream.size).toBe(2);
    stream.onModuleDestroy();
  });

  it('closes streams of a suspended account or an ended session on the recheck', async () => {
    const store = notificationStore([gauss]);
    const stream = new NotificationStream(store.prisma);
    const res = fakeResponse();
    stream.open(
      res as never,
      { userId: gauss.id, sessionId: 's1', expiresAt: null },
      { type: 'hello', unread: 0 },
    );
    store.mock.user.findMany.mockResolvedValueOnce([
      { id: gauss.id, suspended_at: null, sessions: [] },
    ]);
    await stream.recheckAll();
    expect(res.written.join('')).toContain('session_ended');
    expect(stream.size).toBe(0);
  });
});
