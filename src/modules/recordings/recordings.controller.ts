import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { TrashService } from '../../trash/trash.service';
import { RecordingsService } from './recordings.service';
import { RenameRecordingDto, StartRecordingDto } from './dto/recording.dto';

/**
 * A chat's recordings (recordings.service.ts). Every route checks the person can read, or write in, the chat the recording belongs to, and answers 404 when they cannot see it: who can read the chat can play and read the transcript, who can write can add, rename, and try again, and whoever added a recording or owns the chat can move it to the trash.
 */
@Controller('recordings')
export class RecordingsController {
  constructor(
    private readonly recordings: RecordingsService,
    private readonly trash: TrashService,
  ) {}

  /** Starts a recording before its file is uploaded: `{ recording, upload_url, upload_type }`. Refused with 402 `code: "plan_limit"` when the file is larger than the plan uploads or the month's audio recordings or video time are used, 415 for a file that is not audio or video, and 400 or 413 for one too short or too long. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  start(@CurrentUser('id') userId: string, @Body() dto: StartRecordingDto) {
    return this.recordings.start(userId, dto);
  }

  /** The file is uploaded: it is checked and queued, and the chat hears `recording.changed` with change "added". */
  @Post(':id/uploaded')
  @HttpCode(HttpStatus.OK)
  uploaded(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.recordings.uploaded(userId, id);
  }

  /** `{ recordings, can_edit }`, newest first. */
  @Get('chat/:chatId')
  list(
    @CurrentUser('id') userId: string,
    @Param('chatId', ParseUUIDPipe) chatId: string,
  ) {
    return this.recordings.list(userId, chatId);
  }

  @Get(':id')
  get(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.recordings.get(userId, id);
  }

  /** The transcript as far as it has got: `{ id, status, transcriber, language, duration_ms, pieces_done, pieces_total, stills_status, passages: [{ index, start_ms, end_ms, text, speaker, sentences: [{ start_ms, end_ms, text }] }], stills: [{ at_ms, width, height, url }] }`. */
  @Get(':id/transcript')
  transcript(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.recordings.transcript(userId, id);
  }

  @Patch(':id')
  rename(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenameRecordingDto,
  ) {
    return this.recordings.rename(userId, id, dto.title);
  }

  /** Transcribes a failed recording again, from the piece that failed. */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post(':id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  retry(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.recordings.retry(userId, id);
  }

  /** Moves the recording to the trash; whoever added it or the chat's owner may. Answers `{ kind: "recording", id, trashed: true, deleted_at, purge_at }`, or `{ id, cancelled: true }` for an upload stopped before it finished, which is removed outright. */
  @Delete(':id')
  async remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    if (await this.recordings.cancelUpload(userId, id))
      return { id, cancelled: true };
    return this.trash.moveRecording(userId, id);
  }
}
