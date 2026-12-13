/**
 * The AI layer: the old browser-driven chat route, the streamed chat that stores its own messages, people's own keys, Platform AI, usage, the settings routes, and the embeddings worker that ranks passages by meaning when a provider is set.
 */
import { StorageModule } from '../modules/storage/storage.module';
import { Module } from '@nestjs/common';
import { AIController } from './ai.controller';
import { AIService } from './ai.service';
import { AiChatController } from './ai-chat.controller';
import { AiChatService } from './ai-chat.service';
import { AiKeysService } from './ai-keys.service';
import { AiSettingsController } from './ai-settings.controller';
import { AiUsageService } from './ai-usage.service';
import { PlatformAiController } from './platform-ai.controller';
import { PlatformAiService } from './platform-ai.service';
import { PDFModule } from '../modules/pdf/pdf.module';
import { FusionController } from './fusion/fusion.controller';
import { FusionService } from './fusion/fusion.service';
import { EmbeddingsService } from './embeddings/embeddings.service';
import { LearnController } from './learn/learn.controller';
import { LearnService } from './learn/learn.service';
import { PathsService } from './learn/paths.service';

@Module({
  imports: [PDFModule, StorageModule],
  controllers: [
    AIController,
    AiSettingsController,
    AiChatController,
    PlatformAiController,
    FusionController,
    LearnController,
  ],
  providers: [
    AIService,
    AiChatService,
    AiKeysService,
    AiUsageService,
    PlatformAiService,
    FusionService,
    EmbeddingsService,
    LearnService,
    PathsService,
  ],
  exports: [
    AIService,
    AiChatService,
    AiKeysService,
    AiUsageService,
    PlatformAiService,
    EmbeddingsService,
  ],
})
export class AIModule {}
