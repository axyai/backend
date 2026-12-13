import { Global, Module } from '@nestjs/common';
import { AlertChecksService } from './alert-checks.service';
import { AlertsService } from './alerts.service';

/** Alerts to the operators' webhook (ALERT_WEBHOOK_URL): the sender, shared by anything that has something to say, and the checks that run on a timer. Global, so the panel can read the alerts' state without importing this module. */
@Global()
@Module({
  providers: [AlertsService, AlertChecksService],
  exports: [AlertsService],
})
export class AlertsModule {}
