import { Module } from '@nestjs/common';
import { DictationRateGuard } from './dictation-rate.guard';
import { SpeechController } from './speech.controller';
import { SpeechService } from './speech.service';

/** Dictation: speech in, words out (speech.service.ts). */
@Module({
  controllers: [SpeechController],
  providers: [SpeechService, DictationRateGuard],
})
export class SpeechModule {}
