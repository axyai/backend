/**
 * The Platform AI switch for the root administrator: whether people whose plan includes the assistant may use the company's model keys. Off until turned on here. Guarded like every operators' route (AdminGuard); turning it on or off needs a fresh confirmation from the administrator's authenticator, because it decides whether the company pays for answers, and is written to the audit log.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AdminGuard,
  ROOT_ONLY_IN_PANEL,
  type AdminRequest,
} from '../admin/admin.guard';
import { StepUpService } from '../admin/step-up.service';
import { AuditService } from '../audit/audit.service';
import { PlatformAiService } from './platform-ai.service';
import { PlatformAiDto } from './dto/ai-layer.dto';

@Controller('admin/platform-ai')
@UseGuards(AdminGuard)
export class PlatformAiController {
  constructor(
    private readonly platform: PlatformAiService,
    private readonly stepUp: StepUpService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  state() {
    return this.platform.state();
  }

  @Put()
  async set(@Req() request: AdminRequest, @Body() body: PlatformAiDto) {
    const entry = {
      actor: { id: request.admin.id, email: request.admin.email },
      action: 'admin.platform_ai.update',
      target: {
        type: 'platform_setting',
        id: 'platform_ai',
        label: 'Platform AI',
      },
      req: request,
      risk: 'high',
    } as const;
    try {
      if (request.admin.role !== 'root')
        throw new ForbiddenException(ROOT_ONLY_IN_PANEL);
      await this.stepUp.assertFresh(request.admin);
      const before = await this.platform.state();
      const after = await this.platform.setEnabled(
        body.enabled,
        request.admin.id,
      );
      void this.audit.record({
        ...entry,
        before: { enabled: before.enabled },
        after: { enabled: after.enabled },
        outcome: 'done',
      });
      return after;
    } catch (error) {
      void this.audit.record({
        ...entry,
        outcome:
          error instanceof HttpException && error.getStatus() < 500
            ? 'refused'
            : 'failed',
        reason: error instanceof Error ? error.message : 'It failed.',
      });
      throw error;
    }
  }
}
