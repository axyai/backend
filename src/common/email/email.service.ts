import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { decideMailDelivery } from './mail-delivery';
import { MailEventsService } from './mail-events.service';

export interface OutgoingMail {
  to: string;
  subject: string;
  /** The plain-text body. Outside production this is what is written to the log, so a sign-in code can be read there. */
  text: string;
  html: string;
  /** Where a reply goes, when it should not go to the sender: the writer of a contact-form message. */
  replyTo?: string;
  /** Extra headers, such as List-Unsubscribe on notification mail. */
  headers?: Record<string, string>;
}

/**
 * The one place mail leaves the server. Every sender goes through `send`, which asks `decideMailDelivery` whether the message may go, and holds back mail to a suppressed address (MailEventsService): in production and development it is sent; tests and reserved addresses only reach the log. It returns whether the message was handled (sent, or logged in its place) and never throws, so a caller decides what a failed delivery means.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private client: Resend | null = null;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly events?: MailEventsService,
  ) {}

  async send(mail: OutgoingMail): Promise<boolean> {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    const delivery = decideMailDelivery(
      {
        nodeEnv: this.config.get<string>('NODE_ENV'),
        hasApiKey: Boolean(apiKey),
      },
      mail.to,
    );

    if (delivery === 'log') {
      this.logger.log(
        `[mail, not sent] to ${mail.to} | ${mail.subject} | ${mail.text}`,
      );
      return true;
    }

    if (delivery === 'drop') {
      // The body is left out on purpose: in production it can hold a sign-in code or an invitation link.
      this.logger.error(
        `Mail not sent (${apiKey ? 'the address cannot receive mail' : 'RESEND_API_KEY is not set'}): ${mail.subject}`,
      );
      return false;
    }

    // An address that bounced for good, reported Axya's mail as spam, or was suppressed by Resend gets nothing more until an operator lifts it (Mail page).
    if (await this.events?.suppressed(mail.to)) {
      this.logger.warn(
        `Mail not sent (the address is suppressed): ${mail.subject}`,
      );
      return false;
    }

    try {
      // The client is made on first use, because its constructor throws without a key and the server must still start in development.
      this.client ??= new Resend(apiKey);
      const from =
        this.config.get<string>('EMAIL_FROM') ||
        // The name this setting had before; read until every env file uses EMAIL_FROM.
        this.config.get<string>('RESEND_FROM_EMAIL') ||
        'Axya <noreply@axya.org>';
      const result = await this.client.emails.send({
        from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
        ...(mail.headers ? { headers: mail.headers } : {}),
      });
      if (result.error) {
        this.logger.error(
          `Mail provider refused "${mail.subject}": ${result.error.name}`,
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error(
        `Mail provider failed for "${mail.subject}": ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      return false;
    }
  }
}
