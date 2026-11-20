import { Controller, Get } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PlanLimitsService } from '../common/plan-limits.service';

/** The signed-in person's plan and this month's use of it. */
@Controller('usage')
export class UsageController {
  constructor(private readonly plans: PlanLimitsService) {}

  /** `{ plan, plan_name, tier, status, overridden, period: { start, resets_at }, measures: { <measure>: { used, limit, remaining } }, limits, hard_limits, entitlements }`; a null limit is unlimited. */
  @Get('me')
  me(@CurrentUser('id') userId: string) {
    return this.plans.usageFor(userId);
  }
}
