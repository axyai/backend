import {
  Body,
  Controller,
  HttpCode,
  Optional,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { DictationRateGuard } from './dictation-rate.guard';
import { MAX_DICTATION_BYTES } from './speech.limits';
import { SpeechService, type Clip, type Transcript } from './speech.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PlanLimitsService } from '../common/plan-limits.service';

/**
 * `POST /speech/transcribe`: a signed-in person's dictation. Multipart, with the clip in `audio` and its length in `duration_ms`; the answer is `{ text, language, duration_ms, transcriber }`. Free on every plan and limited only by rate: 30 a minute from one address, and 15 a minute and 120 an hour for each person. The clip is held in memory (never on disk) and one byte more than the limit is read, so a clip over it is refused with our own sentence instead of being cut short.
 */
@Controller('speech')
export class SpeechController {
  constructor(
    private readonly speech: SpeechService,
    /** Records each clip transcribed and its length, for the panel's numbers; nothing is limited by it. */
    @Optional() private readonly plans?: PlanLimitsService,
  ) {}

  @Post('transcribe')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @UseGuards(DictationRateGuard)
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_DICTATION_BYTES + 1, files: 1, fields: 4 },
    }),
  )
  async transcribe(
    @CurrentUser('id') userId: string,
    @UploadedFile() audio: Clip | undefined,
    @Body('duration_ms') durationMs?: string,
  ): Promise<Transcript> {
    const transcript = await this.speech.transcribe(audio, durationMs);
    void this.plans
      ?.countDictation(userId, transcript.duration_ms)
      .catch(() => undefined);
    return transcript;
  }
}
