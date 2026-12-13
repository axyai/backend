import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailModule } from '../email/email.module';
import { ChatsModule } from '../../chats/chats.module';
import { MessagesModule } from '../../messages/messages.module';
import { ProjectsModule } from '../../projects/projects.module';
import { ProjectMembersModule } from '../../project-members/project-members.module';
import { ChatParticipantsModule } from '../../chat-participants/chat-participants.module';
import { PanelsModule } from '../../panels/panels.module';
import { FilesModule } from '../../files/files.module';
import { UsersModule } from '../../users/users.module';
import { BillingModule } from '../../billing/billing.module';
import { AIModule } from '../../ai/ai.module';
import { StorageModule } from '../../modules/storage/storage.module';
import { PDFModule } from '../../modules/pdf/pdf.module';
import { ArxivModule } from '../../modules/arxiv/arxiv.module';
import { DoiModule } from '../../modules/doi/doi.module';
import { LibraryModule } from '../../modules/library/library.module';
import { LibraryService } from '../../modules/library/library.service';
import { YjsModule } from '../../yjs/yjs.module';
import { YjsGateway } from '../../yjs/yjs.gateway';
import { AuditModule } from '../../audit/audit.module';
import { UsageModule } from '../../usage/usage.module';
import { AdminAccessModule } from '../../admin/admin-access.module';
import { AdminModule } from '../../admin/admin.module';
import { fakePrisma } from './fake-prisma.testing-spec';

/** Resolves every provider of the modules these access fixes touched, with Prisma replaced by a fake and made-up settings, so a missing or renamed dependency fails here rather than at start-up. Nothing is initialised, listened on, or connected. */
describe('module wiring', () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = { ...saved };
  });

  it('builds every controller and service', async () => {
    process.env = {
      ...saved,
      NODE_ENV: 'test',
      JWT_SECRET: 'a-test-secret-that-is-long-enough',
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: 'whsec_fake',
      BUCKET_ACCESS_KEY_ID: '',
      BUCKET_SECRET_ACCESS_KEY: '',
      OPENAI_API_KEY: '',
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      imports: [
        // Settings come from the made-up values above; the env file is never read.
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        PrismaModule,
        EmailModule,
        // Global in the app: the audit writer, and the operators' guard the Platform AI switch uses.
        AuditModule,
        UsageModule,
        AdminAccessModule,
        AdminModule,
        ChatsModule,
        MessagesModule,
        ProjectsModule,
        ProjectMembersModule,
        ChatParticipantsModule,
        PanelsModule,
        FilesModule,
        UsersModule,
        BillingModule,
        AIModule,
        StorageModule,
        PDFModule,
        ArxivModule,
        DoiModule,
        LibraryModule,
        YjsModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma().prisma)
      .compile();

    expect(moduleRef.get(YjsGateway)).toBeInstanceOf(YjsGateway);
    expect(moduleRef.get(LibraryService)).toBeInstanceOf(LibraryService);
  });
});
