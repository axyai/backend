/**
 * What the operators' panel watches, in the demonstration world, so its pages are not only empty states: the tester granted the panel (development only, as no seeded account is the root administrator), a paper of Lise Meitner's whose read took too long and a recording of hers that could not be read as audio (each with the sentence the app itself writes), one stored object the bucket refused to delete until the cleanup gave up, and a week of what the mail provider reported, with two invitations that bounced and their addresses held back. Hilbert's failed renewal, the other invoices, and Galois's student verification are written with the people (world.ts, extras-seed.ts). Nothing here names a real Stripe id, a stored file, or a real message: the keys name nothing in the bucket.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { upsert, type Row } from './db';
import { DAY, demoId, HOUR, MINUTE, TESTER_ID } from './model';
import { personId } from './people';
import { chatIdOf, type World } from './world';

const ENV = 'development';

export const OPERATIONS_IDS = {
  paper: demoId('ops:pdf:meitner-failed'),
  recording: demoId('ops:recording:meitner-failed'),
  deletion: demoId('ops:storage:gave-up'),
};
/** The addresses mail is held back from after they bounced: example.org accepts no mail. */
export const SUPPRESSED = ['chebyshev@example.org', 'thurston@example.org'];

async function seedAccess(db: PrismaClient) {
  // A grant made by a person always names who made it; this one names nobody, which is how --reset tells it from a real one.
  const tester = await db.user.findUnique({
    where: { id: TESTER_ID },
    select: { admin_granted_at: true },
  });
  if (tester && !tester.admin_granted_at)
    await db.user.update({
      where: { id: TESTER_ID },
      data: { admin_granted_at: new Date(), admin_granted_by: null },
    });
}

async function seedFailures(db: PrismaClient, now: Date) {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const meitner = personId('meitner');
  const chat = chatIdOf('fission');

  // Hahn and Strassmann's paper, scanned at a high resolution: two reads, both stopped at the time limit.
  const key = `${ENV}/pdfs/usr_${meitner}/chat_${chat}/${ago(2 * DAY).getTime()}_Hahn_Strassmann_1939.pdf`;
  const paper = {
    chat_id: chat,
    file_name: 'Hahn and Strassmann 1939, Naturwissenschaften 27.pdf',
    file_size: 31_400_000,
    s3_url: key,
    s3_key: key,
    source_type: 'upload',
    uploaded_by: meitner,
    uploaded_at: ago(2 * DAY - 20 * MINUTE),
    is_active: true,
    text_status: 'failed',
    text_error:
      'Reading this PDF took too long, so it was stopped. Try again, or upload a smaller file.',
    text_attempts: 2,
    text_started_at: ago(2 * DAY - 40 * MINUTE),
    text_source: 'layer',
  };
  await db.pDF.upsert({
    where: { id: OPERATIONS_IDS.paper },
    update: { ...paper, s3_key: undefined, s3_url: undefined },
    create: { id: OPERATIONS_IDS.paper, ...paper },
  });

  // Her upload of a talk: the file could not be read as audio, so its count was given back.
  const recording = {
    chat_id: chat,
    created_by: meitner,
    title: 'Talk on the disintegration of uranium by neutrons',
    kind: 'audio',
    source: 'upload',
    s3_key: `${ENV}/recordings/usr_${meitner}/chat_${chat}/${ago(DAY).getTime()}_uranium_talk.m4a`,
    mime_type: 'audio/mp4',
    file_size: 42_800_000,
    duration_ms: 2_940_000,
    status: 'failed',
    error: 'This file could not be read as audio or video',
    attempts: 1,
    seek_status: 'none',
    usage_measure: null,
    usage_amount: 0,
    created_at: ago(DAY),
  };
  await db.recording.upsert({
    where: { id: OPERATIONS_IDS.recording },
    update: { ...recording, s3_key: undefined },
    create: { id: OPERATIONS_IDS.recording, ...recording },
  });

  // A recording of a chat deleted for good, which the bucket refused to delete eight times; the cleanup gave up and keeps the record.
  await upsert(db, 'storage_deletions', [
    {
      id: OPERATIONS_IDS.deletion,
      key: `${ENV}/recordings/usr_${personId('hilbert')}/chat_${demoId('ops:erased-chat')}/1757000000000_grundlagen_lecture.webm`,
      reason: 'purge',
      attempts: 8,
      last_error: 'AccessDenied: Access Denied',
      next_attempt_at: ago(2 * DAY),
      gave_up_at: ago(2 * DAY),
      created_at: ago(6 * DAY),
      updated_at: ago(2 * DAY),
    },
  ]);
}

/** A week of what Resend reported: sign-in codes and a notification digest to the tester, the operators' test message, and two invitations to example.org addresses that bounced. */
async function seedMail(db: PrismaClient, now: Date) {
  const at = (days: number, hours = 0) =>
    new Date(now.getTime() - days * DAY + hours * HOUR);
  const messages: {
    key: string;
    to: string;
    subject: string;
    events: { type: string; day: number; hours?: number; detail?: string }[];
  }[] = [
    {
      key: 'code-1',
      to: 'razz@axya.org',
      subject: 'Your Login Code',
      events: [
        { type: 'sent', day: 6 },
        { type: 'delivered', day: 6 },
        { type: 'opened', day: 6, hours: 0.1 },
      ],
    },
    {
      key: 'thurston',
      to: 'thurston@example.org',
      subject:
        'Maryam Mirzakhani invited you to join "Counting simple closed geodesics"',
      events: [
        { type: 'sent', day: 4 },
        {
          type: 'delivery_delayed',
          day: 4,
          hours: 1,
          detail: 'The receiving server did not answer; Resend will try again.',
        },
        {
          type: 'bounced',
          day: 4,
          hours: 7,
          detail: 'Permanent: the domain accepts no mail.',
        },
      ],
    },
    {
      key: 'test',
      to: 'admin@axya.org',
      subject: 'Axya mail test',
      events: [
        { type: 'sent', day: 3 },
        { type: 'delivered', day: 3 },
      ],
    },
    {
      key: 'chebyshev',
      to: 'chebyshev@example.org',
      subject: 'Razz invited you to join "Gaps between primes"',
      events: [
        { type: 'sent', day: 2 },
        {
          type: 'bounced',
          day: 2,
          hours: 0.2,
          detail: 'Permanent: the domain accepts no mail.',
        },
      ],
    },
    {
      key: 'digest',
      to: 'razz@axya.org',
      subject: '3 things happened in Axya',
      events: [
        { type: 'sent', day: 1 },
        { type: 'delivered', day: 1 },
        { type: 'opened', day: 1, hours: 2 },
        {
          type: 'clicked',
          day: 1,
          hours: 2,
          detail: 'http://localhost:2340/notifications',
        },
      ],
    },
    {
      key: 'code-2',
      to: 'razz@axya.org',
      subject: 'Your Login Code',
      events: [
        { type: 'sent', day: 0.3 },
        { type: 'delivered', day: 0.3 },
      ],
    },
  ];
  const rows: Row[] = [];
  for (const m of messages)
    m.events.forEach((e, i) => {
      const when = new Date(at(e.day, e.hours ?? 0).getTime() + i * 4_000);
      rows.push({
        id: demoId(`mail:${m.key}:${i}`),
        email_id: demoId(`mail-message:${m.key}`),
        type: e.type,
        recipient: m.to,
        subject: m.subject,
        detail: e.detail ?? null,
        occurred_at: when,
        received_at: new Date(when.getTime() + 2_000),
      });
    });
  await upsert(db, 'email_events', rows);
  await upsert(
    db,
    'email_suppressions',
    SUPPRESSED.map((address) => ({
      address,
      reason: 'bounced',
      detail: 'Permanent: the domain accepts no mail.',
      created_at: at(address.startsWith('thurston') ? 4 : 2),
    })),
    { key: ['address'] },
  );
}

export async function seedOperationsDemo(
  db: PrismaClient,
  world: World,
  log: (line: string) => void,
) {
  await seedAccess(db);
  await seedFailures(db, world.now);
  await seedMail(db, world.now);
  log(
    '    the tester can open the operators’ panel; a failed read and recording, a deletion given up on, and a week of mail',
  );
}

/** What `--reset` puts back beyond the seed's ids: the tester's grant, only when this seed made it, and the addresses it held back. */
export async function resetOperationsDemo(db: PrismaClient) {
  await db.user.updateMany({
    where: {
      id: TESTER_ID,
      admin_granted_by: null,
      admin_granted_at: { not: null },
    },
    data: { admin_granted_at: null },
  });
  await db.emailSuppression.deleteMany({
    where: { address: { in: SUPPRESSED } },
  });
}
