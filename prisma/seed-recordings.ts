/**
 * Seeds one recording with its transcript: `seedRecording(prisma, row)` writes the recording (ready), its transcript as timed passages, and, when the bucket is set up, a quiet generated tone as its audio, so the player has something to play and every time in the transcript can be sought. The words are the test transcriber's scripted lecture (src/modules/recordings/test-transcriber.ts) and the recording says so (`transcriber: "test"`); no speech service is called. It is safe to run twice: the row is written with upsert, its passages are replaced, and the audio goes to a fixed key. It refuses to run in production, as the seeds that call it do.
 */
import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import type { PrismaClient } from '../generated/prisma/client';
import {
  createS3Client,
  getS3Config,
  StorageFolder,
} from '../src/common/config/storage.config';
import {
  LECTURE,
  TEST_TRANSCRIBER,
  testTranscript,
} from '../src/modules/recordings/test-transcriber';
import {
  buildPassages,
  type SpokenSegment,
} from '../src/modules/recordings/transcript';

export interface SeedRecording {
  id: string;
  chat_id: string;
  created_by: string;
  title: string;
  created_at?: Date;
}

const RATE = 8_000;

/** A quiet tone that rises and falls with each sentence, as 8-bit mono WAV, with its loudness four times a second for the player's waveform. */
function tone(
  segments: SpokenSegment[],
  durationMs: number,
): { wav: Buffer; peaks: number[] } {
  const samples = Math.round((durationMs / 1000) * RATE);
  const data = Buffer.alloc(samples, 128);
  const peaks = new Array<number>(Math.ceil(durationMs / 250)).fill(0);
  for (const segment of segments) {
    const from = Math.round((segment.startMs / 1000) * RATE);
    const to = Math.min(samples, Math.round((segment.endMs / 1000) * RATE));
    const length = Math.max(1, to - from);
    for (let i = from; i < to; i++) {
      const t = i / RATE;
      // Each sentence swells and fades, with the slow wobble of someone speaking.
      const shape = Math.sin((Math.PI * (i - from)) / length) ** 0.5;
      const level = 0.1 * shape * (0.7 + 0.3 * Math.sin(2 * Math.PI * 3.1 * t));
      data[i] = 128 + Math.round(127 * level * Math.sin(2 * Math.PI * 196 * t));
      const at = Math.floor((t * 1000) / 250);
      peaks[at] = Math.max(peaks[at], Math.round(level * 1000) / 100);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(samples, 40);
  return { wav: Buffer.concat([header, data]), peaks };
}

/** Writes the recording and returns its sentences with their times (for a seeded reply that cites them), and whether its audio could be stored. */
export async function seedRecording(
  prisma: PrismaClient,
  row: SeedRecording,
): Promise<{ segments: SpokenSegment[]; durationMs: number; stored: boolean }> {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Recordings are not seeded in production.');
  // The scripted lecture once through: the sentence that says what it is, then the proof.
  const segments = testTranscript(0, 3_600_000, false).segments.slice(
    0,
    LECTURE.length + 1,
  );
  const durationMs = segments[segments.length - 1].endMs + 1_500;
  const passages = buildPassages(segments, 0, durationMs);
  const { wav, peaks } = tone(segments, durationMs);

  const config = {
    get: (name: string) => process.env[name],
  } as unknown as ConfigService;
  const env = process.env.BUCKET_ENV || process.env.NODE_ENV || 'prod';
  const s3_key = `${env}/${StorageFolder.RECORDING}/usr_${row.created_by}/chat_${row.chat_id}/seed_${row.id}.wav`;
  let stored = false;
  try {
    const client = createS3Client(config);
    if (client) {
      await client.send(
        new PutObjectCommand({
          Bucket: getS3Config(config).bucketName,
          Key: s3_key,
          Body: wav,
          ContentType: 'audio/wav',
        }),
      );
      stored = true;
    }
  } catch {
    // Without a bucket the recording is still seeded; its transcript reads, and the player says the audio cannot be played.
    stored = false;
  }

  const data = {
    chat_id: row.chat_id,
    created_by: row.created_by,
    title: row.title,
    kind: 'audio',
    source: 'upload',
    s3_key,
    mime_type: 'audio/wav',
    file_size: wav.length,
    duration_ms: durationMs,
    status: 'ready',
    error: null,
    pieces_total: 1,
    pieces_done: 1,
    transcriber: TEST_TRANSCRIBER,
    language: 'en',
    stills_status: 'none',
    peaks,
    // A seeded recording is not counted against anyone's month.
    usage_measure: null,
    usage_amount: 0,
    ready_at: row.created_at ?? new Date(),
    deleted_at: null,
    deleted_by: null,
    ...(row.created_at ? { created_at: row.created_at } : {}),
  };
  await prisma.recording.upsert({
    where: { id: row.id },
    update: data,
    create: { id: row.id, ...data },
  });
  await prisma.recordingPiece.deleteMany({ where: { recording_id: row.id } });
  await prisma.recordingPiece.create({
    data: {
      recording_id: row.id,
      piece_index: 0,
      start_ms: 0,
      end_ms: durationMs,
      status: 'done',
    },
  });
  await prisma.recordingPassage.deleteMany({ where: { recording_id: row.id } });
  await prisma.recordingPassage.createMany({
    data: passages.map((passage, index) => ({
      recording_id: row.id,
      passage_index: index,
      ...passage,
    })),
  });
  return { segments, durationMs, stored };
}
