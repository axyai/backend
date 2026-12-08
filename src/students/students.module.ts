import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import {
  StudentsController,
  StudentsWebhookController,
} from './students.controller';
import { StudentsService } from './students.service';

/** Student pricing: verification and the student coupon on a subscription (students.service.ts). */
@Module({
  imports: [BillingModule],
  controllers: [StudentsController, StudentsWebhookController],
  providers: [StudentsService],
  exports: [StudentsService],
})
export class StudentsModule {}
