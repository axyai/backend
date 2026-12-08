import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Req,
  UseGuards,
  type RawBodyRequest,
} from '@nestjs/common';
import { BillingOpenGuard } from '../billing/billing-open';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { IsString, Matches } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { StudentsService } from './students.service';

export class ConfirmStudentDto {
  @IsString()
  @Matches(/^[A-Za-z0-9-]{8,64}$/, {
    message: 'That verification id is not one the verifier gives.',
  })
  verification_id!: string;
}

/**
 * Student pricing (students.service.ts). `GET /students/me` answers `{ available, status: "none" | "pending" | "verified" | "expired", verified_until, can_verify, verifier }`; `POST /students/verify` starts a verification and answers the same with `url`, the verifier's form to open (null when the development verifier decided at once); `POST /students/confirm { verification_id }` records the verification the form sent the person back with.
 */
@Controller('students')
export class StudentsController {
  constructor(private readonly students: StudentsService) {}

  @Get('me')
  me(@CurrentUser('id') userId: string) {
    return this.students.state(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('verify')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  verify(@CurrentUser('id') userId: string) {
    return this.students.start(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('confirm')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  confirm(@CurrentUser('id') userId: string, @Body() body: ConfirmStudentDto) {
    return this.students.confirm(userId, body.verification_id);
  }
}

/** SheerID calls this without a session and proves itself with its signature over the raw body instead (sheerid.ts). */
@Public()
@SkipThrottle()
@Controller('students/webhook')
export class StudentsWebhookController {
  constructor(private readonly students: StudentsService) {}

  @Post('sheerid')
  @HttpCode(200)
  sheerid(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-sheerid-signature') signature?: string,
  ) {
    return this.students.webhook(req.rawBody, signature);
  }
}
