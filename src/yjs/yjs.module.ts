import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { YjsGateway } from './yjs.gateway';
import { YjsPersistenceService } from './yjs-persistence.service';
import { LiveEvents } from './live-events.service';
import { LiveDocsService } from './live-docs.service';
import { PanelsModule } from '../panels/panels.module';

/** The live connection (yjs.gateway.ts) and what the routes call to reach it (LiveEvents, LiveDocsService). Global, so any route can tell the chat what it changed without each module importing this one. */
@Global()
@Module({
  imports: [
    ConfigModule,
    PanelsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const secret = configService.get<string>('JWT_SECRET');
        if (!secret) {
          throw new Error(
            'FATAL: JWT_SECRET environment variable is required. ' +
              'The application cannot start without a secure signing key.',
          );
        }
        return { secret };
      },
    }),
  ],
  providers: [YjsGateway, YjsPersistenceService, LiveEvents, LiveDocsService],
  exports: [YjsGateway, YjsPersistenceService, LiveEvents, LiveDocsService],
})
export class YjsModule {}
