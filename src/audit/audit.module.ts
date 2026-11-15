import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/** Global, so any route that changes something for an operator records it through the one writer. */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
