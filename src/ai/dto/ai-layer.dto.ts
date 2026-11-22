/**
 * The bodies and queries of the AI routes: the streamed chat, people's own keys, their preferences, their usage, and the Platform AI switch. Every field is checked here, with messages in plain words, and anything a DTO does not declare is dropped by the global pipe.
 */
import { validImages } from '../chat-images';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import {
  LOCAL_PROVIDER,
  PLATFORM_PROVIDER,
  PROVIDER_IDS,
} from '../ai-providers';
import { IsFusion, type StreamFusion } from '../fusion/fusion-request';
import { SEARCH_MODES, type SearchMode } from '../web/grounding-format';

/** Every value a request may name as the provider: a provider people bring keys for, the platform's keys, or the local test model. */
export const REQUESTABLE_PROVIDERS = [
  ...PROVIDER_IDS,
  PLATFORM_PROVIDER,
  LOCAL_PROVIDER,
] as const;

const PROVIDER_MESSAGE = `The provider must be one of ${REQUESTABLE_PROVIDERS.slice(0, -1).join(', ')}, or ${LOCAL_PROVIDER}.`;

/** The longest message a person can send. */
export const MAX_MESSAGE_LENGTH = 100_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A passage the person added to the question: from the reader, `{ pdf_id, page, text, highlight_id? }`, from a recording's transcript, `{ recording_id, start_ms, end_ms, text }`, or from a linked file in the file viewer, `{ source_file_id, line_start, line_end, text }` (or `{ source_file_id, page, text }` for a PDF kept with a project). Its PDF, recording, or file must be in this chat, or in another chat of its project that the person may read (a file also in the project's own links, for a member); any other is dropped. */
export interface StreamQuote {
  pdf_id?: string;
  page?: number;
  text: string;
  highlight_id?: string;
  recording_id?: string;
  start_ms?: number;
  end_ms?: number;
  source_file_id?: string;
  line_start?: number;
  line_end?: number;
}

/** The last line a linked file's quote may name: a text file is at most 1 MB, so far fewer lines than this. */
const MAX_LINE = 1_000_000;
const isLine = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= MAX_LINE;

/** A week, in milliseconds: no recording is longer, so no time in one is later. */
const MAX_TIME_MS = 7 * 24 * 3_600_000;
const isTime = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= MAX_TIME_MS;

/** Checked as one value, so the refusal reads as one sentence rather than a property path; the service copies only the fields of the quote's kind. */
/** Images with a question: at most four, each a PNG, JPEG, WebP, or GIF in base64 of about 2 MB at most (ai/chat-images.ts). */
function IsImages() {
  return ValidateBy({
    name: 'isImages',
    validator: {
      validate: (value: unknown) => validImages(value),
      defaultMessage: () =>
        'Send at most 4 images with one message, each a PNG, JPEG, WebP, or GIF of up to about 2 MB.',
    },
  });
}

function IsQuotes() {
  return ValidateBy({
    name: 'isQuotes',
    validator: {
      validate: (value: unknown) =>
        Array.isArray(value) &&
        value.every((quote) => {
          if (!quote || typeof quote !== 'object') return false;
          const q = quote as Record<string, unknown>;
          const text =
            typeof q.text === 'string' &&
            q.text.trim().length >= 1 &&
            q.text.length <= 4_000;
          if (q.source_file_id !== undefined)
            return (
              text &&
              q.pdf_id === undefined &&
              q.recording_id === undefined &&
              typeof q.source_file_id === 'string' &&
              UUID.test(q.source_file_id) &&
              (q.line_start === undefined
                ? Number.isInteger(q.page) &&
                  (q.page as number) >= 1 &&
                  (q.page as number) <= 100_000
                : isLine(q.line_start) &&
                  isLine(q.line_end) &&
                  q.line_end >= q.line_start)
            );
          if (q.recording_id !== undefined)
            return (
              text &&
              q.pdf_id === undefined &&
              typeof q.recording_id === 'string' &&
              UUID.test(q.recording_id) &&
              isTime(q.start_ms) &&
              isTime(q.end_ms) &&
              q.end_ms >= q.start_ms
            );
          return (
            typeof q.pdf_id === 'string' &&
            UUID.test(q.pdf_id) &&
            Number.isInteger(q.page) &&
            (q.page as number) >= 1 &&
            (q.page as number) <= 100_000 &&
            text &&
            (q.highlight_id === undefined ||
              q.highlight_id === null ||
              (typeof q.highlight_id === 'string' && UUID.test(q.highlight_id)))
          );
        }),
      defaultMessage: () =>
        'Each quoted passage needs its text (1 to 4,000 characters) and where it is from: the id of its PDF and its page number (from 1), the id of its recording and its start and end in milliseconds, or the id of its linked file and its first and last lines.',
    },
  });
}

/** A panel the person attached to the question: `{ panel_id, selection? }`. It must be a panel of this chat; any other is dropped. */
export interface StreamPanel {
  panel_id: string;
  selection?: string;
}

/** How many panels one question may carry, and the longest selection from one. */
export const MAX_STREAM_PANELS = 4;
export const MAX_PANEL_SELECTION = 20_000;

function IsPanelRefs() {
  return ValidateBy({
    name: 'isPanelRefs',
    validator: {
      validate: (value: unknown) =>
        Array.isArray(value) &&
        value.every((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const p = entry as Record<string, unknown>;
          return (
            typeof p.panel_id === 'string' &&
            UUID.test(p.panel_id) &&
            (p.selection === undefined ||
              p.selection === null ||
              (typeof p.selection === 'string' &&
                p.selection.length <= MAX_PANEL_SELECTION))
          );
        }),
      defaultMessage: () =>
        `Each attached panel needs its id, and a selection from it of at most ${MAX_PANEL_SELECTION.toLocaleString('en-US')} characters.`,
    },
  });
}

/** The body of `POST /chats/:id/messages/stream`. The conversation is read from the database, never from here. With `regenerate_of`, no new message is stored and `content` may be left out. */
export class StreamMessageDto {
  @ValidateIf(
    (o: StreamMessageDto) => !o.regenerate_of || o.content !== undefined,
  )
  @IsString({ message: 'Write the message as text.' })
  @Length(1, MAX_MESSAGE_LENGTH, {
    message: 'A message is between 1 and 100,000 characters.',
  })
  content?: string;

  @IsOptional()
  @IsString({ message: 'The model must be a model id.' })
  @MaxLength(200, { message: 'That model id is too long.' })
  model?: string;

  @IsOptional()
  @IsIn(REQUESTABLE_PROVIDERS, { message: PROVIDER_MESSAGE })
  provider?: string;

  @IsOptional()
  @IsUUID('all', { message: 'client_message_id must be a UUID.' })
  client_message_id?: string;

  @IsOptional()
  @IsUUID('all', { message: 'regenerate_of must be the id of a reply.' })
  regenerate_of?: string;

  /** Passages from the reader that go with the question, stored with it and always offered to the model. */
  @IsOptional()
  @IsArray({ message: 'Send the quoted passages as a list.' })
  @ArrayMaxSize(5, {
    message: 'Send at most 5 quoted passages with one message.',
  })
  @IsQuotes()
  quotes?: StreamQuote[];

  /** Panels from beside the chat that go with the question: each one's current version is sealed, stored with the question, and given to the model as text, with the part the person selected when they chose one. */
  @IsOptional()
  @IsArray({ message: 'Send the attached panels as a list.' })
  @ArrayMaxSize(MAX_STREAM_PANELS, {
    message: `Attach at most ${MAX_STREAM_PANELS} panels to one message.`,
  })
  @IsPanelRefs()
  panels?: StreamPanel[];

  /** Fusion instead of one model: the drafting models and the one that writes the fused answer (fusion/fusion.service.ts); `provider` and `model` are then not read. */
  @IsOptional()
  @IsFusion()
  fusion?: StreamFusion;

  /** Search before answering: the scholarly indexes, the web, or both (web/grounding.service.ts), or `auto`, decided per question (web/search-decision.ts). Not read with `fusion`. */
  @IsOptional()
  @IsIn([...SEARCH_MODES, 'auto'], { message: 'Search is auto, papers, web, or both.' })
  search?: SearchMode | 'auto';

  /** Learning mode: the model teaches as a tutor (learning-instructions.ts). */
  @IsOptional()
  @IsBoolean({ message: 'Learn is true or false.' })
  learn?: boolean;

  /** Learning mode's phase to move the chat to with this message: probe (a new subject, measured before it is taught: the /learn command), practice (problems: /practice), or teach. */
  /** Images sent with the question, shown to the model with it (ai/chat-images.ts). */
  @IsOptional()
  @IsImages()
  images?: { media_type: string; data: string }[];

  @IsOptional()
  @IsIn(['probe', 'practice', 'teach'], {
    message: 'The learning phase is probe, practice, or teach.',
  })
  learn_phase?: 'probe' | 'practice' | 'teach';
}

/** The body of `PUT /ai/keys/:provider`. The key is checked with the provider before it is stored. */
export class SaveKeyDto {
  @IsString({ message: 'Enter the API key.' })
  @Length(1, 512, {
    message: 'An API key is between 1 and 512 characters.',
  })
  key: string;

  @IsOptional()
  @IsString({ message: 'The base URL must be text.' })
  @MaxLength(300, { message: 'That URL is too long.' })
  base_url?: string;
}

/** The body of `PATCH /ai/preferences`. A field left out is kept; null clears it. */
export class AiPreferencesDto {
  @IsOptional()
  @IsIn(REQUESTABLE_PROVIDERS, { message: PROVIDER_MESSAGE })
  provider?: string | null;

  @IsOptional()
  @IsString({ message: 'The model must be a model id.' })
  @MaxLength(200, { message: 'That model id is too long.' })
  model?: string | null;

  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: 'Temperature must be a number.' },
  )
  @Min(0, { message: 'Temperature is between 0 and 2.' })
  @Max(2, { message: 'Temperature is between 0 and 2.' })
  temperature?: number | null;

  @IsOptional()
  @IsInt({ message: 'The longest answer must be a whole number of tokens.' })
  @Min(256, {
    message: 'The longest answer is between 256 and 128,000 tokens.',
  })
  @Max(128_000, {
    message: 'The longest answer is between 256 and 128,000 tokens.',
  })
  max_output_tokens?: number | null;

  @IsOptional()
  @IsString({ message: 'The note must be text.' })
  @MaxLength(2_000, { message: 'The note is at most 2,000 characters.' })
  system_note?: string | null;
}

/** The query of `GET /ai/models`. */
export class ModelsQueryDto {
  @IsIn(REQUESTABLE_PROVIDERS, { message: PROVIDER_MESSAGE })
  provider: string;

  @IsOptional()
  @IsIn(['0', '1', 'true', 'false'], {
    message: 'refresh must be 1 or 0.',
  })
  refresh?: string;
}

/** The query of `GET /ai/usage`: a date range, the last 30 days when left out. */
export class UsageQueryDto {
  @IsOptional()
  @IsDateString({}, { message: 'from must be a date, such as 2026-11-01.' })
  from?: string;

  @IsOptional()
  @IsDateString({}, { message: 'to must be a date, such as 2026-11-30.' })
  to?: string;
}

/** The body of `PUT /admin/platform-ai`. */
export class PlatformAiDto {
  @IsBoolean({ message: 'enabled must be true or false.' })
  enabled: boolean;
}
