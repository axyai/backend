import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PlanLimitsService } from '../common/plan-limits.service';
import { UsageController } from './usage.controller';

/** One PlanLimitsService for the whole server, so every route checks and counts through the same one (its upload burst window lives in it). */
@Global()
@Module({
  imports: [PrismaModule],
  controllers: [UsageController],
  providers: [PlanLimitsService],
  exports: [PlanLimitsService],
})
export class UsageModule {}
