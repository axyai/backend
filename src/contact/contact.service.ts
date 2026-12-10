import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../common/email/email.service';
import { wrapEmailTemplate } from '../common/email/email-template';
import { escapeHtml } from '../common/email/mail-delivery';
import { siteDomain } from '../common/site';
import { ContactDto, ContactTopic } from './dto/contact.dto';

const TOPIC_LABELS: Record<ContactTopic, string> = {
  question: 'A question',
  support: 'Help with an account',
  plans: 'Plans and billing',
  other: 'Something else',
};

/** One line, with no control characters: a name goes into the subject, and a line break there could add a header. */
function oneLine(text: string): string {
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Carries a message from the site's contact form to Axya's own inbox: CONTACT_TO when it is set, otherwise contact@<domain>, whatever the topic (the topic is in the subject). The writer's address is the Reply-To, never the sender, so the mail passes the domain's own checks and a reply reaches the writer.
 */
@Injectable()
export class ContactService {
  constructor(
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  /** Where a message about this topic is delivered. */
  recipient(topic: ContactTopic): string {
    const configured = (this.config.get<string>('CONTACT_TO') ?? '').trim();
    if (configured) return configured;
    return `contact@${siteDomain()}`;
  }

  async send(body: ContactDto): Promise<{ sent: true }> {
    // The hidden field was filled: answer as if the message went, so the program that filled it learns nothing.
    if (body.website?.trim()) return { sent: true };

    const topic = body.topic ?? 'question';
    const name = oneLine(body.name);
    const to = this.recipient(topic);
    const subject = `${TOPIC_LABELS[topic]}, from ${name}`;
    const text = `${body.message}\n\n${name}\n${body.email}`;
    const html = wrapEmailTemplate({
      preheader: escapeHtml(subject),
      content: `
        <p style="margin: 0 0 16px 0; font-weight: 600;">${escapeHtml(subject)}</p>
        <p style="margin: 0 0 16px 0; white-space: pre-wrap;">${escapeHtml(body.message)}</p>
        <p style="margin: 0;">${escapeHtml(name)}<br>${escapeHtml(body.email)}</p>`,
    });

    const delivered = await this.email.send({
      to,
      subject,
      text,
      html,
      replyTo: body.email,
    });
    if (!delivered) {
      throw new ServiceUnavailableException(
        `Your message could not be sent. Write to ${to} from your own email instead.`,
      );
    }
    return { sent: true };
  }
}
