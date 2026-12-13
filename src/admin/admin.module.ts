import { Module } from '@nestjs/common';
import { AIModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { UsersService } from '../users/users.service';
import { AdminActionsService } from './admin-actions.service';
import { AdminBillingService } from './admin-billing.service';
import { AdminInsightsController } from './admin-insights.controller';
import { AdminMailService } from './admin-mail.service';
import { AdminOperationsService } from './admin-operations.service';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

/** The operators' panel's routes. The guard and the confirmation store come from AdminAccessModule (global); the audit writer from AuditModule (global). UsersService is provided here because UsersModule does not export it, and the panel ends sessions and deletes accounts through the same calls the person's own Settings use. */
@Module({
  imports: [AuthModule, AIModule],
  controllers: [AdminController, AdminInsightsController],
  providers: [
    AdminService,
    AdminActionsService,
    AdminMailService,
    AdminBillingService,
    AdminOperationsService,
    UsersService,
  ],
})
export class AdminModule {}
