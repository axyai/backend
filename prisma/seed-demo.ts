/**
 * The development seed: a small world in which every feature of Axya has one concrete, correct example. The tester (razz@axya.org, Pro, an administrator in development, every entitlement on) and eleven historical scientists at example.org (which never receives mail); four projects in use and one in the trash; ten chats of the tester's, each showing particular features with real mathematics (a paper read and cited, a scan read optically, a seminar recording, a linked source cited by line, answer artifacts, a deep research run, a Fusion answer, answers asked for again, a deleted message, a shared chat with a mention, and desk panels with histories); a library of eighteen real papers, one from Zotero; and a few of everything else: notifications, the trash, stars, invitations, plan usage, invoices with one failed payment, a student, a failed paper read and recording, a stuck deletion, a week of mail, and an audit log. The content is in prisma/seed-demo/ (chats/tester.ts lists the chats and what each shows).
 *
 * Run it from an empty, migrated database or over an earlier run: `NODE_ENV=development npm run seed:demo`. Every row's id is derived from a stable key (seed-demo/model.ts: ids start with de5eed00), and the accounts the browser harness signs in as keep their fixed ids (Noether, Gauss, Riemann, and the tester), so a second run updates the rows the first wrote and adds none. It refuses to run unless NODE_ENV is development, and it never calls a paid provider: papers come from arXiv through the server's own code, the scan is read by the development test extractor, and recordings use the test transcriber. Flags: `--no-fetch` skips bringing papers in from arXiv (the replies that cite them are left out; everything else is written; `npm run seed:dev` runs this); `--reset` removes what this seed wrote, except the harness accounts.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { loadEnvFiles } from '../src/common/env';
import { upsert, type Row } from './seed-demo/db';
import { removeExtraFiles, seedExtras } from './seed-demo/extras-seed';
import { seedLibraries } from './seed-demo/library-seed';
import { DEMO_ID_PREFIX, TESTER_ID } from './seed-demo/model';
import { seedNotifications } from './seed-demo/notifications';
import {
  resetOperationsDemo,
  seedOperationsDemo,
} from './seed-demo/operations-seed';
import { paperIds, seedPapers } from './seed-demo/papers-seed';
import { FIXED_IDS } from './seed-demo/people';
import { buildWorld, monthStart, type World } from './seed-demo/world';

loadEnvFiles();
if (process.env.NODE_ENV !== 'development') {
  throw new Error(
    'The development seed runs only with NODE_ENV=development, against the development database.',
  );
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const log = (line: string) => console.log(line);
const fixed = new Set(FIXED_IDS);
const PREFIX = `${DEMO_ID_PREFIX}%`;

/** Rows keyed by user_id whose id may be another one (the app made the row before this seed ran): written with that id kept, then read back. */
async function upsertByUser(table: string, rows: Row[]) {
  await upsert(prisma, table, rows, { key: ['user_id'], keep: ['id'] });
  const found = await prisma.$queryRawUnsafe<{ id: string; user_id: string }[]>(
    `SELECT id, user_id FROM "${table}" WHERE user_id = ANY($1::text[])`,
    `{${rows.map((r) => `"${String(r.user_id)}"`).join(',')}}`,
  );
  return new Map(found.map((r) => [r.user_id, r.id]));
}

async function writePeople(world: World) {
  // The harness accounts keep what their owners changed since (name, username, bio, picture, and when they joined).
  await upsert(
    prisma,
    'users',
    world.users.filter((u) => !fixed.has(u.id as string)),
  );
  await upsert(
    prisma,
    'users',
    world.users.filter((u) => fixed.has(u.id as string)),
    {
      keep: [
        'email',
        'username',
        'full_name',
        'bio',
        'avatar_url',
        'created_at',
      ],
    },
  );
  await upsert(prisma, 'user_security', world.security, {
    key: ['user_id'],
    keep: ['id'],
  });
  await upsert(prisma, 'user_sessions', world.sessions);
  // A model a person chose since is kept.
  await upsert(prisma, 'ai_preferences', world.aiPreferences, {
    key: ['user_id'],
    nothing: true,
  });
  const billingIds = await upsertByUser('user_billing', world.billing);
  const owner = new Map(
    world.billing.map((b) => [b.id as string, b.user_id as string]),
  );
  await upsert(
    prisma,
    'invoices',
    world.invoices.map((inv) => ({
      ...inv,
      billing_id: billingIds.get(owner.get(inv.billing_id as string)!)!,
    })),
  );
  await upsert(prisma, 'plan_overrides', world.overrides, {
    key: ['user_id'],
    keep: ['created_at'],
  });
}

async function writeProjects(world: World) {
  await upsert(prisma, 'projects', world.projects);
  await upsert(prisma, 'project_members', world.members, {
    key: ['project_id', 'user_id'],
    keep: ['id'],
  });
}

async function writeChats(world: World) {
  await upsert(prisma, 'chats', world.chats);
  await upsert(prisma, 'chat_participants', world.participants, {
    key: ['chat_id', 'user_id'],
    keep: ['id'],
  });
  await upsert(
    prisma,
    'messages',
    world.messages.filter((m) => !world.paperMessageIds.has(m.id)),
  );
  await upsert(prisma, 'panels', world.panels);
  await upsert(prisma, 'panel_versions', world.panelVersions);
  await upsert(prisma, 'panel_references', world.panelReferences);
  // A star is unique per person and thing, so one made by hand for the same thing is kept as it is.
  await upsert(
    prisma,
    'stars',
    world.stars.filter((s) => s.chat_id),
    { key: ['user_id', 'chat_id'], keep: ['id'] },
  );
  await upsert(
    prisma,
    'stars',
    world.stars.filter((s) => s.project_id),
    { key: ['user_id', 'project_id'], keep: ['id'] },
  );
}

/** The calls the replies cost, then this month's counts: set for everyone, except that the tester's month keeps whatever was used by hand beyond the seed's count. */
async function writeUsage(world: World) {
  await upsert(prisma, 'ai_usage', world.usage);
  const tester = world.planUsage.filter((r) => r.user_id === TESTER_ID);
  await upsert(
    prisma,
    'plan_usage',
    world.planUsage.filter((r) => r.user_id !== TESTER_ID),
    { key: ['user_id', 'measure', 'period'] },
  );
  for (const r of tester)
    await prisma.$executeRaw`INSERT INTO plan_usage (user_id, measure, period, used, updated_at) VALUES (${TESTER_ID}, ${r.measure as string}, ${r.period as Date}::date, ${r.used as number}, now()) ON CONFLICT (user_id, measure, period) DO UPDATE SET used = GREATEST(plan_usage.used, EXCLUDED.used), updated_at = now()`;
}

async function writeRest(world: World) {
  await upsert(prisma, 'workspace_invites', world.invites);
  await upsert(prisma, 'audit_logs', world.audit);
}

/** Message and token counts of the seed's chats from their stored messages (some written by later steps), and of its projects from their chats. */
async function recount() {
  await prisma.$executeRawUnsafe(`
    UPDATE chats c SET
      total_messages_count = s.total, user_messages_count = s.asked, assistant_messages_count = s.answered,
      prompt_tokens_used = s.prompt, completion_tokens_used = s.completion, total_tokens_used = s.prompt + s.completion,
      panel_reference_messages_count = s.refs, last_active_at = GREATEST(c.last_active_at, s.last), updated_at = GREATEST(c.updated_at, s.last)
    FROM (
      SELECT chat_id, count(*)::int AS total, (count(*) FILTER (WHERE role = 'user'))::int AS asked, (count(*) FILTER (WHERE role = 'assistant'))::int AS answered,
        COALESCE(sum(prompt_tokens), 0)::int AS prompt, COALESCE(sum(completion_tokens), 0)::int AS completion,
        (count(*) FILTER (WHERE has_panel_references))::int AS refs, max(created_at) AS last
      FROM messages WHERE deleted_at IS NULL GROUP BY chat_id
    ) s
    WHERE c.id = s.chat_id AND c.id LIKE '${PREFIX}'`);
  await prisma.$executeRawUnsafe(`
    UPDATE projects p SET
      total_messages_count = s.total, user_messages_count = s.asked, assistant_messages_count = s.answered,
      prompt_tokens_used = s.prompt, completion_tokens_used = s.completion, total_tokens_used = s.prompt + s.completion,
      last_activity_at = GREATEST(p.last_activity_at, s.last), updated_at = GREATEST(p.updated_at, s.last)
    FROM (
      SELECT project_id, sum(total_messages_count)::int AS total, sum(user_messages_count)::int AS asked, sum(assistant_messages_count)::int AS answered,
        sum(prompt_tokens_used)::int AS prompt, sum(completion_tokens_used)::int AS completion, max(last_active_at) AS last
      FROM chats WHERE project_id IS NOT NULL AND deleted_at IS NULL GROUP BY project_id
    ) s
    WHERE p.id = s.project_id AND p.id LIKE '${PREFIX}'`);
}

/* ---------- Counting and reset ---------- */

/** The tables whose rows carry the seed's ids, in the order `--reset` deletes them (a row before what it points at). */
const TABLES = [
  'notifications',
  'message_sources',
  'panel_references',
  'pdf_highlights',
  'stars',
  'zotero_records',
  'library_items',
  'library_folders',
  'library_tags',
  'libraries',
  'linked_sources',
  'recordings',
  'pdfs',
  'panel_versions',
  'panels',
  'messages',
  'chat_participants',
  'chats',
  'project_members',
  'projects',
  'papers',
  'connections',
  'workspace_invites',
  'audit_logs',
  'ai_usage',
  'invoices',
  'user_billing',
  'user_sessions',
  'user_security',
  'ai_preferences',
  'student_verifications',
  'storage_deletions',
  'email_events',
  'users',
];

async function countMine(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) {
    const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM "${table}" WHERE id LIKE '${PREFIX}'`,
    );
    const n = Number(rows[0].n);
    if (n) out[table] = n;
  }
  return out;
}

/** Removes what this seed wrote: every row with its ids, the stored files they name, and what it changed on the harness accounts (this month's counts lose what the seed set, the development overrides go, a billing row the app made goes back to Free). The harness accounts themselves stay. */
async function reset(world: World) {
  const gone: Record<string, number> = {};
  gone.stored_files =
    (await paperIds.removeStored(prisma)) + (await removeExtraFiles(prisma));
  await resetOperationsDemo(prisma);
  for (const table of TABLES) {
    // A catalogue row is removed only when no library item, the seed's or anyone's, still uses it.
    const extra =
      table === 'papers'
        ? ' AND NOT EXISTS (SELECT 1 FROM library_items i WHERE i.paper_id = papers.id)'
        : '';
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM "${table}" WHERE id LIKE '${PREFIX}'${extra}`,
    );
    if (n) gone[table] = n;
  }
  gone.plan_overrides = (
    await prisma.planOverride.deleteMany({
      where: {
        user_id: { in: FIXED_IDS },
        note: { startsWith: 'Development seed' },
      },
    })
  ).count;
  await prisma.userBilling.updateMany({
    where: { user_id: { in: FIXED_IDS } },
    data: {
      stripe_customer_id: null,
      stripe_subscription_id: null,
      plan_name: 'free',
      amount: null,
      next_billing_date: null,
      payment_method_last4: null,
      payment_method_brand: null,
      subscribed_at: null,
    },
  });
  const thisMonth = monthStart(world.now);
  for (const r of world.planUsage.filter((x) => fixed.has(x.user_id as string)))
    await prisma.$executeRaw`UPDATE plan_usage SET used = GREATEST(0, used - ${r.used as number}) WHERE user_id = ${r.user_id as string} AND measure = ${r.measure as string} AND period = ${thisMonth}::date`;
  return { gone, left: await countMine() };
}

async function main() {
  const args = process.argv.slice(2);
  const world = buildWorld(new Date());
  if (args.includes('--reset')) {
    const { gone, left } = await reset(world);
    log(`Removed what the development seed wrote: ${JSON.stringify(gone)}`);
    log(
      Object.keys(left).length
        ? `Still present with the seed's ids: ${JSON.stringify(left)}`
        : 'No row with the seed’s ids is left; the harness accounts stay.',
    );
    return;
  }
  const step = async (name: string, run: () => Promise<unknown>) => {
    const started = Date.now();
    await run();
    log(`  ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  };
  log('Writing the development world:');
  await step('people, sessions, billing, overrides', () => writePeople(world));
  await step('projects and members', () => writeProjects(world));
  await step('chats, messages, panels, stars', () => writeChats(world));
  await step('usage and plan counts', () => writeUsage(world));
  await step('invitations and the audit log', () => writeRest(world));
  if (!args.includes('--no-fetch'))
    await step('papers from arXiv, read, highlighted, and cited', () =>
      seedPapers(prisma, world, log),
    );
  await step(
    'the recording, the linked source, the scan, and the student',
    () => seedExtras(prisma, world, log),
  );
  await step('libraries', () => seedLibraries(prisma, world, log));
  await step('notifications', async () =>
    log(`    ${await seedNotifications(prisma, world)} written`),
  );
  await step('what the operators watch', () =>
    seedOperationsDemo(prisma, world, log),
  );
  await step('message counts', () => recount());
  log(`Rows with the seed's ids: ${JSON.stringify(await countMine())}`);
  log(
    `Done. Sign in as razz@axya.org. ${world.users.length} people, ${world.projects.length} projects, ${world.chats.length} chats.`,
  );
}

main()
  .catch((error) => {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
