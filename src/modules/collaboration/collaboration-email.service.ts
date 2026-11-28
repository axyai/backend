import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EmailService } from '../../common/email/email.service';
import { escapeHtml } from '../../common/email/mail-delivery';
import {
  wrapEmailTemplate,
  primaryButton,
  messageQuote,
} from '../../common/email/email-template';

/**
 * Writes the invitation messages for chats and projects and hands them to the mail service, which decides whether they are sent or only logged. Everything a person typed (their name, a title, a note) is escaped before it goes into the HTML.
 */
@Injectable()
export class CollaborationEmailService {
  private readonly logger = new Logger(CollaborationEmailService.name);

  constructor(private readonly email: EmailService) {}

  async sendChatInvite(options: {
    email: string;
    inviterName: string;
    chatTitle: string;
    inviteUrl: string;
    message?: string;
  }): Promise<void> {
    await this.sendInvite({
      ...options,
      title: options.chatTitle,
      heading: "You've been invited to collaborate",
      lead: 'invited you to join the chat',
      subject: `${options.inviterName} invited you to collaborate on "${options.chatTitle}"`,
      text: `${options.inviterName} invited you to collaborate on the chat "${options.chatTitle}". Click the link to join: ${options.inviteUrl}`,
    });
  }

  async sendProjectInvite(options: {
    email: string;
    inviterName: string;
    projectTitle: string;
    inviteUrl: string;
    message?: string;
  }): Promise<void> {
    await this.sendInvite({
      ...options,
      title: options.projectTitle,
      heading: "You've been invited to a project",
      lead: 'invited you to join the project',
      subject: `${options.inviterName} invited you to join "${options.projectTitle}"`,
      text: `${options.inviterName} invited you to collaborate on the project "${options.projectTitle}". Click the link to join: ${options.inviteUrl}`,
    });
  }

  private async sendInvite(options: {
    email: string;
    inviterName: string;
    title: string;
    inviteUrl: string;
    message?: string;
    heading: string;
    lead: string;
    subject: string;
    text: string;
  }): Promise<void> {
    const inviterName = escapeHtml(options.inviterName);
    const title = escapeHtml(options.title);

    const contentHtml = `
        <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 700; color: #e5e5e5;">${options.heading}</h1>
        <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 24px; color: #e5e5e5;">
          <strong>${inviterName}</strong> ${options.lead} <strong>&ldquo;${title}&rdquo;</strong>.
        </p>
        ${options.message ? messageQuote(escapeHtml(options.message)) : ''}
        ${primaryButton('Accept Invitation', escapeHtml(options.inviteUrl))}
        <p style="margin: 0; font-size: 13px; line-height: 20px; color: #999999; text-align: center;">
          This invitation expires in 7 days. If you didn't expect this, you can safely ignore this email.
        </p>`;

    const html = wrapEmailTemplate({
      preheader: escapeHtml(options.subject),
      content: contentHtml,
    });

    const handled = await this.email.send({
      to: options.email,
      subject: options.subject,
      text: options.text,
      html,
    });
    if (!handled) {
      this.logger.error('An invitation message could not be sent.');
      throw new ServiceUnavailableException(
        'The invitation could not be sent by email. Try again in a few minutes.',
      );
    }
  }
}
