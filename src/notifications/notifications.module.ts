import { Global, Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationStream } from './notification-stream.service';
import {
  NotificationTriggers,
  PRESENCE,
} from './notification-triggers.service';
import { YjsGateway } from '../yjs/yjs.gateway';
import { NotificationDelivery } from './notification-delivery.service';

/** Notifications (notifications.service.ts) and what raises them (notification-triggers.service.ts). Global, so a service anywhere raises one by injecting NotificationTriggers (optionally, so its unit tests need nothing) without importing this module. */
@Global()
@Module({
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationStream,
    NotificationTriggers,
    NotificationDelivery,
    { provide: PRESENCE, useExisting: YjsGateway },
  ],
  exports: [NotificationsService, NotificationStream, NotificationTriggers],
})
export class NotificationsModule {}
