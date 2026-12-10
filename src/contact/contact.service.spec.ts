import { ConfigService } from '@nestjs/config';
import { EmailService, OutgoingMail } from '../common/email/email.service';
import { ContactService } from './contact.service';

function serviceWith(env: Record<string, string | undefined> = {}) {
  const send = jest
    .fn<Promise<boolean>, [OutgoingMail]>()
    .mockResolvedValue(true);
  const config = {
    get: (name: string) => env[name],
  } as unknown as ConfigService;
  const email = { send } as unknown as EmailService;
  return { service: new ContactService(config, email), send };
}

const message = {
  topic: 'question' as const,
  name: 'Emmy Noether',
  email: 'noether@example.org',
  message: 'Does Axya read scanned papers from the 1920s?',
};

describe('ContactService', () => {
  it('sends a question to contact@, with the writer as Reply-To', async () => {
    const { service, send } = serviceWith();
    await expect(service.send(message)).resolves.toEqual({ sent: true });
    const mail = send.mock.calls[0][0];
    expect(mail.to).toBe('contact@axya.org');
    expect(mail.replyTo).toBe('noether@example.org');
    expect(mail.subject).toBe('A question, from Emmy Noether');
    expect(mail.text).toContain('Does Axya read scanned papers');
    expect(mail.text).toContain('noether@example.org');
  });

  it('sends a support question to the same address, with its topic in the subject', async () => {
    const { service, send } = serviceWith();
    await service.send({ ...message, topic: 'support' });
    expect(send.mock.calls[0][0].to).toBe('contact@axya.org');
    expect(send.mock.calls[0][0].subject).toBe('Help with an account, from Emmy Noether');
  });

  it('sends everything to CONTACT_TO when it is set', async () => {
    const { service, send } = serviceWith({ CONTACT_TO: 'inbox@axya.org' });
    await service.send({ ...message, topic: 'support' });
    expect(send.mock.calls[0][0].to).toBe('inbox@axya.org');
  });

  it('keeps a line break in the name out of the subject', async () => {
    const { service, send } = serviceWith();
    await service.send({
      ...message,
      name: 'Emmy\r\nBcc: someone@example.org',
    });
    expect(send.mock.calls[0][0].subject).not.toMatch(/[\r\n]/);
  });

  it('escapes markup typed into the message', async () => {
    const { service, send } = serviceWith();
    await service.send({
      ...message,
      message: '<a href="https://example.org">press here</a> please',
    });
    expect(send.mock.calls[0][0].html).not.toContain(
      '<a href="https://example.org">',
    );
    expect(send.mock.calls[0][0].html).toContain('&lt;a href=');
  });

  it('drops a message whose hidden field was filled, and still answers as sent', async () => {
    const { service, send } = serviceWith();
    await expect(
      service.send({ ...message, website: 'https://example.org' }),
    ).resolves.toEqual({ sent: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('answers with the address to write to when the mail cannot go', async () => {
    const { service, send } = serviceWith();
    send.mockResolvedValue(false);
    await expect(service.send(message)).rejects.toThrow(
      'Your message could not be sent. Write to contact@axya.org from your own email instead.',
    );
  });
});
