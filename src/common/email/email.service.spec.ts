import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';
import type { MailEventsService } from './mail-events.service';

const send = jest.fn();
const construct = jest.fn();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation((key: string) => {
    construct(key);
    return { emails: { send } };
  }),
}));

function serviceWith(
  env: Record<string, string | undefined>,
  suppressed = false,
): EmailService {
  const config = {
    get: (name: string) => env[name],
  } as unknown as ConfigService;
  const events = {
    suppressed: jest.fn().mockResolvedValue(suppressed),
  } as unknown as MailEventsService;
  return new EmailService(config, events);
}

const mail = {
  to: 'euler@axya.org',
  subject: 'Your login code',
  text: 'Your login code is: 123456.',
  html: '<p>123456</p>',
};

describe('EmailService', () => {
  beforeEach(() => {
    send.mockReset();
    construct.mockReset();
  });

  it('sends in development when a key is set', async () => {
    send.mockResolvedValue({ data: { id: 'x' }, error: null });
    const service = serviceWith({
      NODE_ENV: 'development',
      RESEND_API_KEY: 'a-key',
    });
    await expect(service.send(mail)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never sends in tests, even with a key set', async () => {
    const service = serviceWith({ NODE_ENV: 'test', RESEND_API_KEY: 'a-key' });
    await expect(service.send(mail)).resolves.toBe(true);
    expect(construct).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not send when NODE_ENV is not set', async () => {
    const service = serviceWith({ RESEND_API_KEY: 'a-key' });
    await expect(service.send(mail)).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('starts and logs without a key in development', async () => {
    const service = serviceWith({ NODE_ENV: 'development' });
    await expect(service.send(mail)).resolves.toBe(true);
    expect(construct).not.toHaveBeenCalled();
  });

  it('holds back mail to an address that bounced for good or reported spam', async () => {
    const service = serviceWith(
      { NODE_ENV: 'production', RESEND_API_KEY: 'a-key' },
      true,
    );
    await expect(service.send(mail)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends in production and reports success', async () => {
    send.mockResolvedValue({ data: { id: 'x' }, error: null });
    const service = serviceWith({
      NODE_ENV: 'production',
      RESEND_API_KEY: 'a-key',
      RESEND_FROM_EMAIL: 'Axya <noreply@axya.org>',
    });
    await expect(service.send(mail)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['euler@axya.org'] }),
    );
  });

  it('reports failure, without throwing, when the provider refuses or throws', async () => {
    const service = serviceWith({
      NODE_ENV: 'production',
      RESEND_API_KEY: 'a-key',
    });
    send.mockResolvedValueOnce({ data: null, error: { name: 'refused' } });
    await expect(service.send(mail)).resolves.toBe(false);
    send.mockRejectedValueOnce(new Error('network'));
    await expect(service.send(mail)).resolves.toBe(false);
  });

  it('reports failure in production without a key, and never mails a reserved address', async () => {
    await expect(
      serviceWith({ NODE_ENV: 'production' }).send(mail),
    ).resolves.toBe(false);
    await expect(
      serviceWith({ NODE_ENV: 'production', RESEND_API_KEY: 'a-key' }).send({
        ...mail,
        to: 'gauss@example.com',
      }),
    ).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
