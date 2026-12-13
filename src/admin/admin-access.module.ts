import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminGuard } from './admin.guard';
import { StepUpService } from './step-up.service';

/** The operators' guard and the fresh-confirmation store, global so a route outside the admin module (the Platform AI switch in the AI module) is guarded and confirmed the same way. */
@Global()
@Module({
  imports: [AuthModule],
  providers: [AdminGuard, StepUpService],
  exports: [AdminGuard, StepUpService],
})
export class AdminAccessModule {}
