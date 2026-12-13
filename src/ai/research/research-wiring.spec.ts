import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailModule } from '../../common/email/email.module';
import { AuditModule } from '../../audit/audit.module';
import { UsageModule } from '../../usage/usage.module';
import { AdminAccessModule } from '../../admin/admin-access.module';
import { YjsModule } from '../../yjs/yjs.module';
import { fakePrisma } from '../../common/access/fake-prisma.testing-spec';
import { AiChatService } from '../ai-chat.service';
import { ResearchModule } from './research.module';
import { ResearchService } from './research.service';
import { GroundingService } from '../web/grounding.service';

/** Resolves the web and research modules with everything they need, Prisma faked, so a missing dependency fails here rather than when the server starts. Nothing is listened on or connected. */
describe('the web and research modules', () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = { ...saved };
  });

  it('build, and grounding installs itself on the chat', async () => {
    process.env = {
      ...saved,
      NODE_ENV: 'test',
      JWT_SECRET: 'a-test-secret-that-is-long-enough',
      BUCKET_ACCESS_KEY_ID: '',
      BUCKET_SECRET_ACCESS_KEY: '',
      OPENAI_API_KEY: '',
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        PrismaModule,
        EmailModule,
        AuditModule,
        UsageModule,
        AdminAccessModule,
        YjsModule,
        ResearchModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma().prisma)
      .compile();
    expect(moduleRef.get(ResearchService)).toBeInstanceOf(ResearchService);
    moduleRef.get(GroundingService).onModuleInit();
    expect(typeof moduleRef.get(AiChatService).ground).toBe('function');
  });
});
