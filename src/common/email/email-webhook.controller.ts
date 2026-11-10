import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { Resend } from 'resend';
import { Public } from '../decorators/public.decorator';
import { MailEventsService, ResendEvent } from './mail-events.service';

/**
 * The mail provider's webhook (`POST /email/webhook`, beside Stripe's `/billing/webhook`), from Resend: what happened to each message Axya sent (delivered, bounced, reported as spam, opened, clicked, failed). Resend calls it without a session and proves itself with a signature over the exact body, made with RESEND_WEBHOOK_SECRET (the `whsec_` secret Resend shows for the endpoint); it sends bursts, so the rate limit does not apply. Without the secret every call is refused, so nothing unsigned is ever stored.
 */
@Public()
@SkipThrottle()
@Controller('email/webhook')
export class EmailWebhookController {
  private readonly logger = new Logger(EmailWebhookController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly events: MailEventsService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') id?: string,
    @Headers('svix-timestamp') timestamp?: string,
    @Headers('svix-signature') signature?: string,
  ) {
    const secret = this.config.get<string>('RESEND_WEBHOOK_SECRET')?.trim();
    if (!secret)
      throw new ServiceUnavailableException(
        'Mail events are not set up on this server.',
      );
    if (!id || !timestamp || !signature || !req.rawBody)
      throw new BadRequestException('The webhook signature is missing.');

    let event: ResendEvent;
    try {
      // Verifying uses only the secret; the client needs some key to be made.
      const client = new Resend(
        this.config.get<string>('RESEND_API_KEY') || 're_verify_only',
      );
      event = client.webhooks.verify({
        payload: req.rawBody.toString('utf8'),
        headers: { id, timestamp, signature },
        webhookSecret: secret,
      }) as unknown as ResendEvent;
    } catch {
      throw new BadRequestException('The webhook signature does not match.');
    }

    try {
      const outcome = await this.events.record(id.slice(0, 200), event);
      return { received: true, outcome };
    } catch (error) {
      // Answered with an error so Resend sends it again later.
      this.logger.error(
        `A mail event could not be stored: ${error instanceof Error ? error.name : 'error'}`,
      );
      throw new ServiceUnavailableException('The event could not be stored.');
    }
  }
}
