import { loadEnvFiles } from './common/env';
// Here as well as in main.ts, so a test that boots this module gets the same environment.
loadEnvFiles();

import {
  MiddlewareConsumer,
  Module,
  NestModule,
  ValidationPipe,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { ConfigModule } from '@nestjs/config';
import { SentryModule } from '@sentry/nestjs/setup';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ProjectsModule } from './projects/projects.module';
import { ChatsModule } from './chats/chats.module';
import { MessagesModule } from './messages/messages.module';
import { FilesModule } from './files/files.module';
import { ProjectMembersModule } from './project-members/project-members.module';
import { ChatParticipantsModule } from './chat-participants/chat-participants.module';
import { PanelsModule } from './panels/panels.module';
import { PrismaModule } from './prisma/prisma.module';
import { EmailModule } from './common/email/email.module';
import { HttpThrottlerGuard } from './common/guards/http-throttler.guard';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { HealthModule } from './health/health.module';
import { CompileModule } from './compile/compile.module';
import { ContactModule } from './contact/contact.module';
import { MetricsModule } from './metrics/metrics.module';
import { MetricsMiddleware } from './metrics/metrics.middleware';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { securityHeaders } from './common/security-headers.middleware';

import { AIModule } from './ai/ai.module';
import { WebModule } from './ai/web/web.module';
import { ResearchModule } from './ai/research/research.module';
import { StorageModule } from './modules/storage/storage.module';
import { PDFModule } from './modules/pdf/pdf.module';
import { ArxivModule } from './modules/arxiv/arxiv.module';
import { DoiModule } from './modules/doi/doi.module';
import { PapersModule } from './modules/papers/papers.module';
import { LibraryModule } from './modules/library/library.module';
import { YjsModule } from './yjs/yjs.module';
import { BillingModule } from './billing/billing.module';
import { UsageModule } from './usage/usage.module';
import { CardsModule } from './cards/cards.module';
import { AuditModule } from './audit/audit.module';
import { AdminAccessModule } from './admin/admin-access.module';
import { AdminModule } from './admin/admin.module';
import { TrashModule } from './trash/trash.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SpeechModule } from './speech/speech.module';
import { RecordingsModule } from './modules/recordings/recordings.module';
import { ConnectionsModule } from './connections/connections.module';
import { StudentsModule } from './students/students.module';
import { AlertsModule } from './alerts/alerts.module';

@Module({
  imports: [
    // Names each request's Sentry scope after its route pattern (GET /chats/:id); does nothing while error reporting is off (SENTRY_DSN not set).
    SentryModule.forRoot(),
    // The env files are read by loadEnvFiles (src/common/env.ts) before this module loads, so ConfigModule only reads the environment.
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    // The default limit for every route: 60 requests a minute from one address. Routes that send mail or cost money set a tighter one with @Throttle.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]),
    PrismaModule,
    UsageModule,
    CardsModule,
    EmailModule,
    HealthModule,
    CompileModule,
    ContactModule,
    MetricsModule,
    AuthModule,
    UsersModule,
    ProjectsModule,
    ChatsModule,
    MessagesModule,
    FilesModule,
    ProjectMembersModule,
    ChatParticipantsModule,
    PanelsModule,
    AIModule,
    WebModule,
    ResearchModule,
    BillingModule,
    StorageModule,
    PDFModule,
    ArxivModule,
    DoiModule,
    PapersModule,
    LibraryModule,
    YjsModule,
    AuditModule,
    AdminAccessModule,
    AdminModule,
    TrashModule,
    NotificationsModule,
    SpeechModule,
    RecordingsModule,
    ConnectionsModule,
    StudentsModule,
    AlertsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Shapes every error answer: a 4xx keeps its sentence, and a 5xx never shows internal text in production.
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
    // Order matters: the rate limit runs first, so a flood of unauthenticated requests is refused before any token is checked.
    { provide: APP_GUARD, useClass: HttpThrottlerGuard },
    // Every route needs a signed-in user unless it is marked @Public().
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Bodies are checked against their DTO class, and properties the DTO does not declare are dropped, so a request cannot set columns a route never meant to accept.
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({ whitelist: true, transform: true }),
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Registered here, not in main.ts, so a test that boots the app gets the same headers and timing as production.
    consumer.apply(securityHeaders, MetricsMiddleware).forRoutes('{*splat}');
  }
}
