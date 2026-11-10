import { createHmac } from 'crypto';
import { ConfigService } from '@nestjs/config';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { fakePrisma } from '../access/fake-prisma.testing-spec';
import {
  linkWithoutSecrets,
  MailEventsService,
  type ResendEvent,
} from './mail-events.service';
import { EmailWebhookController } from './email-webhook.controller';

const event = (type: string, data: ResendEvent['data'] = {}): ResendEvent => ({
  type,
  created_at: '2026-11-12T10:00:00.000Z',
  data: {
    email_id: 'em_1',
    to: ['Noether@Example.org'],
    subject: 'Your sign-in code',
    ...data,
  },
});

function setup() {
  const { prisma, mocks } = fakePrisma();
  mocks.emailEvent.createMany.mockResolvedValue({ count: 1 });
  mocks.emailSuppression.upsert.mockResolvedValue({});
  return { mocks, service: new MailEventsService(prisma) };
}

describe('mail events from Resend', () => {
  it('stores a delivery once per webhook message, with the address lowercased', async () => {
    const { mocks, service } = setup();
    await expect(
      service.record('msg_1', event('email.delivered')),
    ).resolves.toBe('stored');
    expect(mocks.emailEvent.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          id: 'msg_1',
          email_id: 'em_1',
          type: 'delivered',
          recipient: 'noether@example.org',
          subject: 'Your sign-in code',
          detail: null,
          occurred_at: new Date('2026-11-12T10:00:00.000Z'),
        }),
      ],
      skipDuplicates: true,
    });
    mocks.emailEvent.createMany.mockResolvedValue({ count: 0 });
    await expect(
      service.record('msg_1', event('email.delivered')),
    ).resolves.toBe('duplicate');
    expect(mocks.emailSuppression.upsert).not.toHaveBeenCalled();
  });

  it('holds back an address that bounced for good, and not one that bounced for a while', async () => {
    const { mocks, service } = setup();
    await service.record(
      'msg_2',
      event('email.bounced', {
        bounce: {
          type: 'Transient',
          subType: 'MailboxFull',
          message: 'Mailbox full',
        },
      }),
    );
    expect(mocks.emailSuppression.upsert).not.toHaveBeenCalled();
    await service.record(
      'msg_3',
      event('email.bounced', {
        bounce: {
          type: 'Permanent',
          subType: 'General',
          message: 'No such user',
        },
      }),
    );
    expect(mocks.emailSuppression.upsert).toHaveBeenCalledWith({
      where: { address: 'noether@example.org' },
      create: {
        address: 'noether@example.org',
        reason: 'bounced',
        detail: 'Permanent: General: No such user',
      },
      update: {},
    });
  });

  it('holds back an address whose owner reported the mail as spam', async () => {
    const { mocks, service } = setup();
    await service.record('msg_4', event('email.complained'));
    expect(mocks.emailSuppression.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ reason: 'complained' }) as unknown,
      }),
    );
  });

  it('keeps a clicked link without the query string that can carry a token', async () => {
    const { mocks, service } = setup();
    await service.record(
      'msg_5',
      event('email.clicked', {
        click: { link: 'https://axya.org/invite/accept?token=secret-123#x' },
      }),
    );
    const row = (
      mocks.emailEvent.createMany.mock.calls[0] as [
        { data: { detail: string }[] },
      ]
    )[0].data[0];
    expect(row.detail).toBe('https://axya.org/invite/accept');
    expect(linkWithoutSecrets('not a link')).toBeNull();
  });

  it('ignores events that are not about a message Axya sent', async () => {
    const { mocks, service } = setup();
    await expect(
      service.record('msg_6', event('contact.created')),
    ).resolves.toBe('ignored');
    await expect(
      service.record('msg_7', event('email.received')),
    ).resolves.toBe('ignored');
    expect(mocks.emailEvent.createMany).not.toHaveBeenCalled();
  });

  it('removes events past 90 days', async () => {
    const { mocks, service } = setup();
    service.now = () => new Date('2026-11-12T00:00:00.000Z');
    mocks.emailEvent.deleteMany.mockResolvedValue({ count: 3 });
    await expect(service.purgeOld()).resolves.toBe(3);
    expect(mocks.emailEvent.deleteMany).toHaveBeenCalledWith({
      where: { received_at: { lt: new Date('2026-08-14T00:00:00.000Z') } },
    });
  });
});

describe('POST /email/webhook', () => {
  const key = Buffer.from('a-test-signing-key-of-32-bytes!!');
  const secret = `whsec_${key.toString('base64')}`;

  /** Signs a body the way Resend does (Standard Webhooks): base64 HMAC-SHA256 over "id.timestamp.body" with the secret's key. */
  function signed(
    body: string,
    id = 'msg_9',
    at = Math.floor(Date.now() / 1000),
  ) {
    const signature = createHmac('sha256', key)
      .update(`${id}.${at}.${body}`)
      .digest('base64');
    return {
      req: { rawBody: Buffer.from(body) } as RawBodyRequest<Request>,
      id,
      timestamp: String(at),
      signature: `v1,${signature}`,
    };
  }

  function controllerWith(env: Record<string, string>) {
    const record = jest.fn().mockResolvedValue('stored');
    const config = {
      get: (name: string) => env[name],
    } as unknown as ConfigService;
    return {
      record,
      controller: new EmailWebhookController(config, {
        record,
      } as unknown as MailEventsService),
    };
  }

  it('stores an event Resend signed', async () => {
    const { controller, record } = controllerWith({
      RESEND_WEBHOOK_SECRET: secret,
    });
    const body = JSON.stringify(event('email.delivered'));
    const call = signed(body);
    await expect(
      controller.receive(call.req, call.id, call.timestamp, call.signature),
    ).resolves.toEqual({ received: true, outcome: 'stored' });
    expect(record).toHaveBeenCalledWith(
      'msg_9',
      expect.objectContaining({ type: 'email.delivered' }),
    );
  });

  it('refuses a body changed after signing, an old signature, and a missing one', async () => {
    const { controller, record } = controllerWith({
      RESEND_WEBHOOK_SECRET: secret,
    });
    const call = signed(JSON.stringify(event('email.delivered')));
    const changed = {
      rawBody: Buffer.from(JSON.stringify(event('email.complained'))),
    } as RawBodyRequest<Request>;
    await expect(
      controller.receive(changed, call.id, call.timestamp, call.signature),
    ).rejects.toMatchObject({ status: 400 });
    const old = signed('{}', 'msg_10', Math.floor(Date.now() / 1000) - 3600);
    await expect(
      controller.receive(old.req, old.id, old.timestamp, old.signature),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      controller.receive(call.req, call.id, call.timestamp, undefined),
    ).rejects.toMatchObject({ status: 400 });
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses everything while no signing secret is set', async () => {
    const { controller } = controllerWith({});
    const call = signed('{}');
    await expect(
      controller.receive(call.req, call.id, call.timestamp, call.signature),
    ).rejects.toMatchObject({ status: 503 });
  });
});
