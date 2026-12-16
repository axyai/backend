/**
 * Turns the demonstration content into rows, table by table, with every id derived from a stable key and every time counted back from `now`. Pure: the runner writes these rows and `--reset` finds them by their ids. Rows that need the database or the app's own work first (papers brought in from arXiv, the passages a reply cites, recordings, the linked source, the scan, libraries) are made by the runner's other steps.
 */
import { createHash } from 'node:crypto';
import { CHATS } from './content';
import type { Row } from './db';
import {
  DAY,
  demoId,
  MINUTE,
  repliesOf,
  TESTER,
  TESTER_ID,
  type DemoChat,
  type DemoPerson,
  type DemoReply,
  type Route,
} from './model';
import { PEOPLE, personByKey, personId } from './people';
import { PROJECTS } from './projects';

/** A number in [0, 1) from a key, the same on every run. */
export function unit(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0) / 2 ** 32;
}

export const monthStart = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));

/** Axya's standard model answers unless a reply names its own route. */
const STANDARD: Route = {
  source: 'platform',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
};

/** Roughly how a model counts tokens: about 3.6 characters each. */
const tokensOf = (text: string) => Math.max(1, Math.ceil(text.length / 3.6));
/** The instructions every request carries (the base prompt and the artifact formats). */
const SYSTEM_TOKENS = 2_350;

export interface BuiltMessage extends Row {
  id: string;
  chat_id: string;
  created_at: Date;
}

export interface PaperTurn {
  chatKey: string;
  turnIndex: number;
  questionId: string;
  replyIds: string[];
}

export interface World {
  now: Date;
  users: Row[];
  security: Row[];
  sessions: Row[];
  aiPreferences: Row[];
  billing: Row[];
  invoices: Row[];
  overrides: Row[];
  projects: Row[];
  members: Row[];
  chats: Row[];
  participants: Row[];
  messages: BuiltMessage[];
  /** Messages written only once their chat's papers are read: questions with quotes, replies with citations. */
  paperMessageIds: Set<string>;
  paperTurns: PaperTurn[];
  panels: Row[];
  panelVersions: Row[];
  panelReferences: Row[];
  stars: Row[];
  usage: Row[];
  planUsage: Row[];
  invites: Row[];
  audit: Row[];
}

export const chatIdOf = (key: string) => demoId(`chat:${key}`);
export const projectIdOf = (key: string) => demoId(`project:${key}`);

export function buildWorld(now: Date = new Date()): World {
  const ago = (days: number, minutes = 0) =>
    new Date(now.getTime() - days * DAY + minutes * MINUTE);
  const world: World = {
    now,
    users: [],
    security: [],
    sessions: [],
    aiPreferences: [],
    billing: [],
    invoices: [],
    overrides: [],
    projects: [],
    members: [],
    chats: [],
    participants: [],
    messages: [],
    paperMessageIds: new Set(),
    paperTurns: [],
    panels: [],
    panelVersions: [],
    panelReferences: [],
    stars: [],
    usage: [],
    planUsage: [],
    invites: [],
    audit: [],
  };

  /* People and their accounts. */
  for (const p of PEOPLE) {
    const joined = ago(
      p.joinedDaysAgo,
      -Math.floor(unit(`join:${p.key}`) * 600),
    );
    const active = ago(
      p.activeDaysAgo,
      -Math.floor(unit(`active:${p.key}`) * 300),
    );
    world.users.push({
      id: personId(p.key),
      email: p.email,
      username: p.username,
      full_name: p.full_name,
      avatar_url: null,
      bio: p.bio || null,
      subscription_tier: p.plan,
      subscription_status: p.status ?? 'active',
      created_at: joined,
      updated_at: active,
      last_login_at: active,
    });
    if (p.twoFactor)
      world.security.push({
        id: demoId(`security:${p.key}`),
        user_id: personId(p.key),
        two_factor_enabled: true,
        two_factor_secret: null,
        // Shown as a count of codes left; none can ever match, since the server compares SHA-256 digests in hex.
        backup_codes: Array.from(
          { length: 8 },
          (_, i) => `unusable-seed-code-${i + 1}`,
        ),
        last_password_change: null,
        created_at: ago(Math.min(p.joinedDaysAgo, 60)),
        updated_at: ago(Math.min(p.joinedDaysAgo, 60)),
      });
    for (let i = 0; i < (p.sessions ?? 0); i++)
      world.sessions.push(sessionRow(p, i, ago));
    // Every account answers with the development test model until its owner picks another (a choice made since is kept).
    world.aiPreferences.push({
      id: demoId(`aipref:${p.key}`),
      user_id: personId(p.key),
      provider: 'local',
      model: 'local-test-model',
      created_at: joined,
      updated_at: joined,
    });
    const bill = billingFor(p, now, ago);
    if (bill) {
      world.billing.push(bill.row);
      world.invoices.push(...bill.invoices);
    }
  }

  /* Development overrides: the tester gets every entitlement and generous upload limits, keeping Pro's monthly messages so Usage means something; Noether gets what editing a note together and adding project members need, for the harness. */
  world.overrides.push(
    {
      user_id: TESTER_ID,
      limits: {
        files_per_upload: 50,
        upload_bytes: 200 * 1024 * 1024,
        upload_pages: 20_000,
      },
      entitlements: {
        tools: true,
        texer: true,
        connections: true,
        team_members: true,
        collaboration: true,
        premium_models: true,
        fusion_models: true,
      },
      note: 'Development seed: every entitlement and larger uploads, so every page can be tried. Not for production.',
      set_by: null,
      expires_at: null,
      created_at: ago(60),
      updated_at: now,
    },
    {
      user_id: personId('noether'),
      limits: {},
      entitlements: {
        collaboration: true,
        fusion_models: true,
        team_members: true,
      },
      note: 'Development seed: lets the browser harness try collaboration, Fusion, and project members as Noether. Not for production.',
      set_by: null,
      expires_at: null,
      created_at: ago(60),
      updated_at: now,
    },
  );

  /* Projects and members. */
  for (const pr of PROJECTS) {
    world.projects.push({
      id: projectIdOf(pr.key),
      title: pr.title,
      description: pr.description,
      instructions: pr.instructions,
      created_by: personId(pr.owner),
      created_at: ago(pr.day),
      updated_at: ago(pr.day),
      is_archived: false,
      deleted_at: pr.trashed ? ago(pr.trashed.day) : null,
      deleted_by: pr.trashed ? personId(pr.owner) : null,
      last_activity_at: ago(pr.day),
    });
    for (const m of pr.members)
      world.members.push({
        id: demoId(`member:${pr.key}:${m.who}`),
        project_id: projectIdOf(pr.key),
        user_id: personId(m.who),
        role: m.role,
        joined_at: ago(m.day ?? pr.day),
        invited_by: personId(pr.owner),
        status: 'active',
      });
    for (const who of pr.stars ?? [])
      world.stars.push({
        id: demoId(`star:${who}:project:${pr.key}`),
        user_id: personId(who),
        chat_id: null,
        project_id: projectIdOf(pr.key),
        created_at: ago(Math.max(0, pr.day - 2)),
      });
  }

  for (const chat of CHATS) buildChat(world, chat, now, ago);

  /* This month's counts, as the plan meters show them: the seeded chats and the questions of chats since deleted for good. */
  const thisMonth = monthStart(now);
  for (const [who, measures] of Object.entries(PLAN_USAGE))
    for (const [measure, used] of Object.entries(measures))
      world.planUsage.push({
        user_id: personId(who),
        measure,
        period: thisMonth,
        used,
        updated_at: now,
      });

  /* Invitations sent (rows only: a seed sends no mail), one of them accepted. */
  for (const inv of INVITES) {
    const sent = ago(inv.day);
    world.invites.push({
      id: demoId(`invite:${inv.key}`),
      resource_type: 'project',
      resource_id: projectIdOf(inv.project),
      email: inv.email,
      invited_by: personId(inv.by),
      // Not a SHA-256 digest of anything, so no token can ever match it.
      token_hash: `unusable-seed-invite-${demoId(`invite-token:${inv.key}`)}`,
      status: inv.acceptedBy ? 'accepted' : 'pending',
      expires_at: new Date(sent.getTime() + 7 * DAY),
      accepted_at: inv.acceptedBy ? new Date(sent.getTime() + DAY / 3) : null,
      accepted_by: inv.acceptedBy ? personId(inv.acceptedBy) : null,
      metadata: { role: inv.role },
      created_at: sent,
      updated_at: sent,
    });
  }

  /* What the operators did, as the audit service writes it. */
  for (const [i, e] of AUDIT.entries()) world.audit.push(auditRow(e, i, ago));
  return world;
}

/* ---------- Chats ---------- */

function buildChat(
  world: World,
  chat: DemoChat,
  now: Date,
  ago: (days: number, minutes?: number) => Date,
) {
  const chatId = chatIdOf(chat.key);
  // Each chat starts at its own hour of the day.
  let at = ago(
    chat.day,
    -(8 * 60 + Math.floor(unit(`start:${chat.key}`) * 9 * 60)),
  );
  const rows: BuiltMessage[] = [];
  const usage: Row[] = [];
  const rendered: {
    row: BuiltMessage;
    question: BuiltMessage;
    reply: DemoReply;
  }[] = [];
  const askers = new Set<string>([chat.owner]);
  let prev = '';
  chat.turns.forEach((turn, index) => {
    at = new Date(
      at.getTime() +
        (turn.after ??
          (index === 0 ? 0 : 3 + Math.min(25, prev.length / 300))) *
          MINUTE,
    );
    const by = turn.by ?? chat.owner;
    askers.add(by);
    const qId = demoId(`msg:${chat.key}:${index}:q`);
    const needsPapers = Boolean(turn.quotes?.length || turn.cites);
    const question: BuiltMessage = {
      id: qId,
      chat_id: chatId,
      user_id: personId(by),
      role: 'user',
      content: turn.q,
      created_at: at,
      updated_at: turn.edited ? new Date(at.getTime() + 40_000) : at,
      is_edited: Boolean(turn.edited),
      parent_message_id: null,
      has_files: false,
      has_panel_references: Boolean(turn.panels?.length),
      model: null,
      provider: null,
      status: 'complete',
      prompt_tokens: null,
      completion_tokens: null,
      key_source: null,
    };
    rows.push(question);
    if (needsPapers) world.paperMessageIds.add(qId);
    const replyIds: string[] = [];
    let history = rows.reduce((sum, r) => sum + String(r.content).length, 0);
    repliesOf(turn).forEach((reply, n) => {
      const route = reply.route ?? STANDARD;
      const seconds = reply.seconds ?? Math.round(8 + reply.text.length / 55);
      // An answer asked for again comes a few minutes after the one before it.
      at = new Date(
        at.getTime() +
          (n === 0
            ? 0
            : 2 * MINUTE + Math.floor(unit(`again:${qId}:${n}`) * 3 * MINUTE)) +
          seconds * 1000,
      );
      const id = demoId(`msg:${chat.key}:${index}:a${n}`);
      const status = reply.status ?? 'complete';
      const input = SYSTEM_TOKENS + Math.ceil(history / 3.6);
      const output = tokensOf(reply.text);
      const counted = status === 'complete';
      const row: BuiltMessage = {
        id,
        chat_id: chatId,
        user_id: personId(by),
        role: 'assistant',
        content: reply.text,
        created_at: at,
        updated_at: at,
        is_edited: false,
        parent_message_id: qId,
        has_files: false,
        has_panel_references: false,
        model: route.model,
        provider: route.provider,
        status,
        prompt_tokens: counted ? input : null,
        completion_tokens: counted ? output : null,
        key_source: route.source,
      };
      rows.push(row);
      if (reply.render) rendered.push({ row, question, reply });
      replyIds.push(id);
      if (needsPapers) world.paperMessageIds.add(id);
      usage.push(
        ...usageOf(reply, route, id, personId(by), input, output, seconds, at),
      );
      history += reply.text.length;
    });
    if (needsPapers)
      world.paperTurns.push({
        chatKey: chat.key,
        turnIndex: index,
        questionId: qId,
        replyIds,
      });
    prev = repliesOf(turn).at(-1)!.text;
  });
  // A chat begun today ends a few minutes before the run, never after it.
  const last = rows.at(-1)?.created_at ?? at;
  const latest =
    now.getTime() - (5 + Math.floor(unit(`tail:${chat.key}`) * 50)) * MINUTE;
  if (last.getTime() > latest) {
    const shift = last.getTime() - latest;
    for (const r of rows) {
      r.created_at = new Date(r.created_at.getTime() - shift);
      r.updated_at = new Date((r.updated_at as Date).getTime() - shift);
    }
    for (const u of usage)
      u.created_at = new Date((u.created_at as Date).getTime() - shift);
  }
  // A reply that records its own times is written from the times it ended up with.
  for (const { row, question, reply } of rendered)
    row.content = reply.render!(question.created_at, row.created_at);
  world.messages.push(...rows);
  world.usage.push(...usage);

  const first = rows[0]?.created_at ?? ago(chat.day);
  const lastAt = rows.at(-1)?.created_at ?? first;
  const project = chat.project ? projectIdOf(chat.project) : null;
  // Counts are recounted from the stored messages once everything is written (seed-demo.ts), since some turns are written by later steps.
  world.chats.push({
    id: chatId,
    title: chat.title,
    project_id: chat.trashed && project ? null : project,
    created_by: personId(chat.owner),
    created_at: new Date(first.getTime() - 30_000),
    updated_at: lastAt,
    last_active_at: lastAt,
    is_archived: false,
    model_id: rows.find((r) => r.role === 'assistant')?.model ?? STANDARD.model,
    model_version: 'latest',
    deleted_at: chat.trashed ? ago(chat.trashed.day) : null,
    deleted_by: chat.trashed ? personId(chat.trashed.by ?? chat.owner) : null,
    trashed_project_id: chat.trashed && project ? project : null,
  });
  for (const who of new Set<string>([...askers, ...(chat.people ?? [])]))
    world.participants.push({
      id: demoId(`participant:${chat.key}:${who}`),
      chat_id: chatId,
      user_id: personId(who),
      joined_at:
        who === chat.owner ? new Date(first.getTime() - 30_000) : first,
      last_read_message_id:
        who === chat.owner ? (rows.at(-1)?.id ?? null) : null,
      is_archived: false,
    });
  for (const who of chat.stars ?? [])
    world.stars.push({
      id: demoId(`star:${who}:chat:${chat.key}`),
      user_id: personId(who),
      chat_id: chatId,
      project_id: null,
      created_at: lastAt,
    });

  /* Panels, each with its history. */
  for (const panel of chat.panels ?? []) {
    const panelId = demoId(`panel:${chat.key}:${panel.key}`);
    const versions = panel.versions;
    const times = versions.map((v, i) => {
      const t = ago(
        v.day,
        -(9 * 60 + i * 37 + Math.floor(unit(`pv:${panelId}:${i}`) * 300)),
      );
      return t.getTime() > now.getTime() - MINUTE
        ? new Date(now.getTime() - (versions.length - i) * 7 * MINUTE)
        : t;
    });
    world.panels.push({
      id: panelId,
      chat_id: chatId,
      type: panel.type,
      title: panel.title,
      created_at: times[0],
      created_by: personId(versions[0].by),
      last_modified_at: times.at(-1),
      last_modified_by: personId(versions.at(-1)!.by),
      is_active: !panel.trashed,
      deleted_at: panel.trashed ? ago(panel.trashed.day) : null,
      deleted_by: panel.trashed ? personId(panel.trashed.by) : null,
    });
    versions.forEach((v, i) =>
      world.panelVersions.push({
        id: demoId(`panelv:${chat.key}:${panel.key}:${i + 1}`),
        panel_id: panelId,
        content: JSON.stringify(v.content),
        version_number: i + 1,
        created_at: times[i],
        created_by: personId(v.by),
        is_original: i === 0,
        is_current: i === versions.length - 1,
        parent_version_id:
          i === 0 ? null : demoId(`panelv:${chat.key}:${panel.key}:${i}`),
        is_diff: false,
        contributors: [personId(v.by)],
      }),
    );
  }
  chat.turns.forEach((turn, index) =>
    (turn.panels ?? []).forEach((ref, position) => {
      const panel = chat.panels?.find((p) => p.key === ref.key);
      if (!panel)
        throw new Error(
          `${chat.key} attaches a panel it does not have: ${ref.key}`,
        );
      world.panelReferences.push({
        id: demoId(`pref:${chat.key}:${index}:${ref.key}`),
        message_id: demoId(`msg:${chat.key}:${index}:q`),
        panel_id: demoId(`panel:${chat.key}:${panel.key}`),
        panel_version_id: demoId(
          `panelv:${chat.key}:${panel.key}:${panel.versions.length}`,
        ),
        reference_text: ref.selection ?? '',
        reference_position: position,
      });
    }),
  );
}

/* ---------- Usage ---------- */

/** One usage row per model call: a plain reply is one, a fused reply one per draft and one for the final answer, a research run one per call it lists. */
function usageOf(
  reply: DemoReply,
  route: Route,
  messageId: string,
  userId: string,
  input: number,
  output: number,
  seconds: number,
  at: Date,
): Row[] {
  const row = (
    i: number | null,
    call: {
      provider: string;
      model: string;
      input: number;
      output: number;
      ms: number;
    },
    ok: boolean,
    fusion: boolean,
    when: Date,
  ): Row => ({
    id: demoId(i === null ? `usage:${messageId}` : `usage:${messageId}:${i}`),
    user_id: userId,
    provider: call.provider,
    model: call.model,
    requests: 1,
    input_tokens: call.input,
    output_tokens: call.output,
    duration_ms: call.ms,
    ok,
    key_source: route.source,
    fusion_message_id: fusion ? messageId : null,
    created_at: when,
  });
  const fusion = /```fusion\n/.test(reply.text)
    ? readFusionModels(reply.text)
    : null;
  if (fusion)
    return fusion.map((call, i) =>
      row(
        i,
        call,
        true,
        true,
        new Date(at.getTime() - (fusion.length - i) * 4_000),
      ),
    );
  if (reply.calls)
    return reply.calls.map((call, i) =>
      row(
        i,
        call,
        true,
        false,
        new Date(at.getTime() - (reply.calls!.length - i) * 9_000),
      ),
    );
  const status = reply.status ?? 'complete';
  return [
    row(
      null,
      {
        provider: route.provider,
        model: route.model,
        input,
        output: status === 'complete' ? output : Math.ceil(output / 2),
        ms: seconds * 1000,
      },
      status === 'complete',
      false,
      at,
    ),
  ];
}

function readFusionModels(text: string) {
  const match = /```fusion\n([^\n]*)\n```/.exec(text);
  if (!match) return null;
  const record = JSON.parse(match[1]) as {
    drafts: {
      provider: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      start_ms: number;
      end_ms: number;
    }[];
    writer: { provider: string; model: string };
    input_tokens: number;
    output_tokens: number;
    final_start_ms: number | null;
    final_end_ms: number | null;
  };
  const drafts = record.drafts.map((d) => ({
    provider: d.provider,
    model: d.model,
    input: d.input_tokens,
    output: d.output_tokens,
    ms: d.end_ms - d.start_ms,
  }));
  const used = drafts.reduce(
    (s, d) => ({ input: s.input + d.input, output: s.output + d.output }),
    { input: 0, output: 0 },
  );
  return [
    ...drafts,
    {
      provider: record.writer.provider,
      model: record.writer.model,
      input: Math.max(0, record.input_tokens - used.input),
      output: Math.max(0, record.output_tokens - used.output),
      ms: (record.final_end_ms ?? 0) - (record.final_start_ms ?? 0),
    },
  ];
}

/** This month's counts by person and measure: the tester well into Pro's 500 messages, Gauss near Free's 10 (the near-limit notice says 8), Mirzakhani on Max. */
const PLAN_USAGE: Record<string, Record<string, number>> = {
  razz: { messages: 137, files_uploaded: 6, audio_recordings: 2 },
  gauss: { messages: 8 },
  mirzakhani: { messages: 312, files_uploaded: 4 },
  hilbert: { messages: 4 },
  feynman: { messages: 6 },
  hardy: { messages: 3 },
  meitner: { messages: 2, files_uploaded: 1 },
};

/* ---------- Accounts ---------- */

const DEVICES = [
  { device_name: 'MacBook Pro', browser: 'Safari 26', os: 'macOS 26' },
  { device_name: 'iPhone', browser: 'Safari 26', os: 'iOS 26' },
  { device_name: 'ThinkPad X1 Carbon', browser: 'Firefox 147', os: 'Linux' },
];

function sessionRow(
  p: DemoPerson,
  i: number,
  ago: (d: number, m?: number) => Date,
): Row {
  const lastDays = p.activeDaysAgo + 2 + i * 5;
  return {
    id: demoId(`session:${p.key}:${i}`),
    user_id: personId(p.key),
    ...DEVICES[(i + p.key.length) % DEVICES.length],
    // Addresses from the ranges set aside for documentation (RFC 5737), which reach no one.
    ip_address: `${['192.0.2', '198.51.100', '203.0.113'][i % 3]}.${10 + Math.floor(unit(`ip:${p.key}:${i}`) * 200)}`,
    location: null,
    last_active: ago(lastDays, -Math.floor(unit(`seen:${p.key}:${i}`) * 600)),
    created_at: ago(Math.min(p.joinedDaysAgo, lastDays + 20)),
    is_current: false,
  };
}

const PRICES = { pro: [24, 228], max: [49, 468], ultra: [199, 1_908] } as const;

/** The billing row the webhook would have written for a subscription that already existed when paid plans were paused, and its invoices. Customer and subscription ids are this seed's own (demo_...), never Stripe's shapes, so nobody mistakes them for real ones. */
function billingFor(
  p: DemoPerson,
  now: Date,
  ago: (d: number, m?: number) => Date,
) {
  if (p.plan === 'free' || p.subscribedDaysAgo === undefined) return null;
  const id = demoId(`billing:${p.key}`);
  const yearly = p.interval === 'year';
  const amount = p.price ?? PRICES[p.plan][yearly ? 1 : 0];
  const step = yearly ? 365 : 30;
  const plan = `${p.plan[0].toUpperCase()}${p.plan.slice(1)}`;
  const invoices: Row[] = [];
  for (let d = p.subscribedDaysAgo, k = 0; d >= 0; d -= step, k++) {
    const date = ago(d);
    const failed = d - step < 0 && p.status === 'past_due';
    invoices.push({
      id: demoId(`invoice:${p.key}:${k}`),
      billing_id: id,
      invoice_number: `AXYA-DEMO-${p.username.toUpperCase().replace(/[^A-Z]/g, '')}-${String(k + 1).padStart(4, '0')}`,
      amount,
      currency: 'usd',
      status: failed ? 'failed' : 'paid',
      invoice_date: date,
      due_date: date,
      paid_date: failed ? null : new Date(date.getTime() + MINUTE),
      description: `Axya ${plan} (${yearly ? 'yearly' : 'monthly'}${p.price ? ', student price' : ''})`,
      invoice_url: null,
      created_at: date,
      updated_at: date,
    });
  }
  const lastInvoice = invoices.at(-1)!.invoice_date as Date;
  return {
    row: {
      id,
      user_id: personId(p.key),
      stripe_customer_id: `demo_customer_${p.username}`,
      stripe_subscription_id: `demo_subscription_${p.username}`,
      plan_name: p.plan,
      billing_cycle: yearly ? 'year' : 'month',
      amount,
      currency: 'usd',
      next_billing_date: new Date(
        Math.max(lastInvoice.getTime() + step * DAY, now.getTime() + DAY),
      ),
      payment_method_last4: ['4417', '5310', '0332', '8820'][p.key.length % 4],
      payment_method_brand: p.key.length % 2 ? 'visa' : 'mastercard',
      subscribed_at: ago(p.subscribedDaysAgo),
      cancelled_at: null,
      created_at: ago(p.subscribedDaysAgo),
      updated_at: lastInvoice,
    },
    invoices,
  };
}

/* ---------- Invitations and the audit log ---------- */

const INVITES: {
  key: string;
  project: string;
  email: string;
  by: string;
  day: number;
  role: string;
  acceptedBy?: string;
}[] = [
  {
    key: 'primes:chebyshev',
    project: 'primes',
    email: 'chebyshev@example.org',
    by: 'razz',
    day: 2,
    role: 'viewer',
  },
  {
    key: 'geodesics:thurston',
    project: 'geodesics',
    email: 'thurston@example.org',
    by: 'mirzakhani',
    day: 4,
    role: 'editor',
  },
  {
    key: 'primes:riemann',
    project: 'primes',
    email: 'riemann@example.org',
    by: 'razz',
    day: 21,
    role: 'viewer',
    acceptedBy: 'riemann',
  },
];

interface AuditEntry {
  day: number;
  action: string;
  target: { type: string; id?: string; label?: string };
  risk?: 'low' | 'medium' | 'high';
  outcome?: 'done' | 'refused' | 'failed';
  before?: unknown;
  after?: unknown;
  details?: Record<string, unknown>;
  reason?: string;
  actor?: string;
}

/** The root administrator: an address, not an account here. */
const OPERATOR = { id: demoId('operator'), email: 'admin@axya.org' };
const user = (key: string) => {
  const p = personByKey.get(key)!;
  return {
    type: 'user',
    id: personId(key),
    label: `${p.full_name} <${p.email}>`,
  };
};

const AUDIT: AuditEntry[] = [
  {
    day: 20,
    action: 'admin.confirm',
    target: { type: 'admin' },
    risk: 'medium',
  },
  {
    day: 20,
    action: 'admin.platform_ai.update',
    target: {
      type: 'platform_setting',
      id: 'platform_ai',
      label: 'Platform AI',
    },
    risk: 'high',
    before: { enabled: false },
    after: { enabled: true },
  },
  { day: 14, action: 'admin.person.view', target: user('hilbert') },
  {
    day: 14,
    action: 'admin.person.session.end',
    target: user('hilbert'),
    risk: 'medium',
    before: {
      session: {
        device_name: 'ThinkPad X1 Carbon',
        browser: 'Firefox 147',
        os: 'Linux',
      },
    },
    after: { session: null },
  },
  { day: 9, action: 'admin.person.view', target: user('galois') },
  {
    day: 6,
    action: 'admin.confirm',
    target: { type: 'admin' },
    risk: 'medium',
    outcome: 'refused',
    reason: 'That code is not right. Check your authenticator and try again.',
  },
  {
    day: 6,
    action: 'admin.confirm',
    target: { type: 'admin' },
    risk: 'medium',
  },
  {
    day: 3,
    action: 'admin.mail.test',
    target: { type: 'mail', id: 'test', label: 'admin@axya.org' },
    risk: 'low',
    details: { to: 'admin@axya.org', handled: true },
  },
  {
    day: 1,
    action: 'admin.person.view',
    target: user('meitner'),
    actor: TESTER,
  },
  {
    day: 1,
    action: 'admin.access_refused',
    target: { type: 'admin', label: 'GET /admin/overview' },
    risk: 'medium',
    outcome: 'refused',
    actor: 'turing',
    details: { origin: 'http://localhost:2340' },
  },
];

/** A row as AuditService.rowFor stores it: the actor's id and address, the target and its label, the before and after, and how it ended. */
function auditRow(
  e: AuditEntry,
  i: number,
  ago: (d: number, m?: number) => Date,
): Row {
  const actor = e.actor
    ? { id: personId(e.actor), email: personByKey.get(e.actor)!.email }
    : OPERATOR;
  const when = ago(e.day, -(10 * 60 + i * 13));
  // A confirmation names the operator as its target, and when the five minutes it opens end.
  const target =
    e.action === 'admin.confirm'
      ? { type: 'admin', id: actor.id, label: actor.email }
      : e.target;
  const details =
    e.action === 'admin.confirm' && e.outcome !== 'refused'
      ? { confirmed_until: new Date(when.getTime() + 5 * MINUTE).toISOString() }
      : e.details;
  return {
    id: demoId(`audit:${i}`),
    timestamp: when,
    user_id: actor.id,
    action: e.action,
    resource: target.type,
    resource_id: target.id ?? null,
    ip_address: e.actor ? '198.51.100.23' : '203.0.113.7',
    user_agent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    metadata: {
      actor_email: actor.email,
      target_label: target.label ?? null,
      before: e.before ?? null,
      after: e.after ?? null,
      details: details ?? null,
      reason: e.reason ?? null,
    },
    status: e.outcome ?? 'done',
    risk_level: e.risk ?? 'low',
  };
}
