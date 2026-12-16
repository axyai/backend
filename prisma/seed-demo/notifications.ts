/**
 * The bell: notifications raised as the server would have raised them, with its own titles, and written with seed-notifications.ts (category and rank from the kind, never due to be mailed). The tester gets eight of different kinds, each about something seeded (a mention and a message waiting, a comment on their highlight, a finished research run and Fusion answer, being added to a project, a chat about to leave the trash, a new sign-in), and Gauss the near-limit notice his eight of ten messages earn. A row about a paper that was not brought in is left out. Fixed ids, so a second run updates the same rows.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { seedNotification, type SeedNotification } from '../seed-notifications';
import { DAY, demoId, MINUTE, TESTER } from './model';
import { pdfIdOf } from './papers-seed';
import { paperByKey } from './papers';
import { personId } from './people';
import { chatIdOf, projectIdOf, type World } from './world';

type Spec = Omit<
  SeedNotification,
  'id' | 'user_id' | 'occurred_at' | 'actor_id' | 'actor_ids'
> & {
  key: string;
  to?: string;
  by?: string;
  /** Hours before the run. */
  hours: number;
};

const chat = chatIdOf;
const grover = () => pdfIdOf(paperByKey.get('grover')!);

function specs(now: Date): Spec[] {
  const month = now.toISOString().slice(0, 7);
  const resets = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  );
  const resetWords = `${resets.getUTCDate()} ${resets.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
  // The chat in the trash: the hourly sweep raises this notice under the same key, so it is raised once.
  const trashed = new Date(now.getTime() - 27 * DAY);
  return [
    {
      key: 'mention-torus',
      kind: 'chat.mention',
      by: 'mirzakhani',
      chat_id: chat('punctured-torus'),
      title:
        'mentioned you in “Simple closed geodesics on the punctured torus”',
      excerpt:
        '@razz the identity behind my volume recursion is McShane’s. Can you put it on the board next to the pants decomposition, and say how it turns into a volume?',
      link: `/chat/${chat('punctured-torus')}?message=${demoId('msg:punctured-torus:2:q')}`,
      group_key: `chat.mention:${chat('punctured-torus')}`,
      hours: 5,
    },
    {
      key: 'message-gaps',
      kind: 'chat.message',
      by: 'hardy',
      chat_id: chat('prime-gaps'),
      title: 'wrote in “Prime gaps: the records and Maynard’s paper”',
      excerpt:
        'Now that we have Maynard’s paper here: what exactly does his abstract claim?',
      link: `/chat/${chat('prime-gaps')}?message=${demoId('msg:prime-gaps:2:q')}`,
      group_key: `chat.message:${chat('prime-gaps')}`,
      hours: 9,
    },
    {
      key: 'comment-grover',
      kind: 'pdf.comment',
      by: 'feynman',
      pdf_id: grover(),
      chat_id: chat('grover-paper'),
      title:
        'commented on your highlight on page 2 of “arxiv_quant-ph_9605043”',
      excerpt:
        'This is the whole difference: amplitudes interfere, probabilities do not.',
      link: `/chat/${chat('grover-paper')}?pdf=${grover()}&page=2`,
      hours: 2 * 24,
    },
    {
      key: 'research-gaps',
      kind: 'research.finished',
      chat_id: chat('research-gaps'),
      title: 'Your research in “Gaps between primes, researched” is ready',
      link: `/chat/${chat('research-gaps')}?message=${demoId('msg:research-gaps:0:a0')}`,
      hours: 20,
      read: true,
    },
    {
      key: 'fusion-fixed-points',
      kind: 'run.finished',
      chat_id: chat('fixed-points'),
      title:
        'Your fused answer in “Fixed points of a random permutation” is ready',
      link: `/chat/${chat('fixed-points')}?message=${demoId('msg:fixed-points:0:a0')}`,
      hours: 1,
      read: true,
    },
    {
      key: 'added-geodesics',
      kind: 'project.added',
      by: 'mirzakhani',
      project_id: projectIdOf('geodesics'),
      title: 'added you to “Counting simple closed geodesics” as an editor',
      link: `/project/${projectIdOf('geodesics')}`,
      hours: 14 * 24,
      read: true,
    },
    {
      key: 'trash-basel',
      kind: 'trash.expiring',
      subject: `chat:${chat('basel-scratch')}`,
      title:
        'The chat “Scratch: the Basel problem” will be deleted for good in 3 days',
      excerpt: 'Restore it from the trash to keep it.',
      link: '/trash',
      group_key: `trash:chat:${chat('basel-scratch')}`,
      dedupe_key: `trash:chat:${chat('basel-scratch')}:${trashed.getTime()}`,
      hours: 2,
    },
    {
      key: 'sign-in',
      kind: 'security.sign_in',
      title: 'New sign-in to your account from Safari 26 on iOS 26',
      excerpt:
        'From the address 198.51.100.42. If this was not you, end that session in Settings, Security.',
      link: '/settings/security',
      hours: 3 * 24 + 5,
      read: true,
    },
    // Gauss's month: 8 of the 10 messages Free has.
    {
      key: 'gauss-near',
      to: 'gauss',
      kind: 'plan.near',
      subject: 'plan:messages',
      title: 'You have used 8 messages of the 10 your plan has this month',
      excerpt: `It resets on ${resetWords}. Usage shows what is left, and plans with more.`,
      link: '/settings/usage',
      dedupe_key: `plan:messages:${month}:near`,
      hours: 26,
    },
  ];
}

function rows(now: Date): SeedNotification[] {
  return specs(now).map((s) => {
    const { key, to, by, hours, ...rest } = s;
    return {
      ...rest,
      id: demoId(`notification:${key}`),
      user_id: personId(to ?? TESTER),
      actor_id: by ? personId(by) : null,
      actor_ids: by ? [personId(by)] : [],
      occurred_at: new Date(now.getTime() - hours * 60 * MINUTE),
    };
  });
}

export async function seedNotifications(db: PrismaClient, world: World) {
  const live = new Set(
    (
      await db.pDF.findMany({ where: { id: grover() }, select: { id: true } })
    ).map((p) => p.id),
  );
  let written = 0;
  for (const row of rows(world.now)) {
    if (row.pdf_id && !live.has(row.pdf_id)) continue;
    await seedNotification(db, row);
    written++;
  }
  return written;
}
