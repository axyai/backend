import { Global, Module } from '@nestjs/common';
import { EmailService } from './email.service';
import { MailEventsService } from './mail-events.service';
import { EmailWebhookController } from './email-webhook.controller';

/** Global, so every module that sends mail uses the one gated service instead of making its own provider client. It also receives Resend's webhook, whose events the operators' Mail page reads. */
@Global()
@Module({
  controllers: [EmailWebhookController],
  providers: [EmailService, MailEventsService],
  exports: [EmailService, MailEventsService],
})
export class EmailModule {}
