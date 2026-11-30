/**
 * The words and shapes of a deep research run, pure (no Nest, no Prisma), so the service, its tests, and the page's test read the same rules. A run is one ordinary assistant message: its text is the plan while it waits for approval, the report once written (or the findings so far when it stopped early), and after the text one fenced `research` block (one line of JSON) holds everything else: the plan with each step's state, the ceilings, what was read with its labels, what was skipped and why, the notes, and how the run ended. The page draws the run from the block, so a reload, another person in the chat, and a server restart all see the same thing. Kept under MAX_BLOCK_CHARS by shortening snippets and notes first.
 */
import {
  checkFound,
  fencedJson,
  type FoundPaper,
} from '../web/grounding-format';
import type { ResearchCeilings } from './research-limits';
import { blockJson, inertBlocks, withoutBlocks } from '../stored-block';
import { clock } from '../sources';

export const RESEARCH_FENCE = 'research';
export const MAX_BLOCK_CHARS = 150_000;
export const MAX_QUESTION_CHARS = 300;
export const MIN_QUESTION_CHARS = 3;

export const WHERE = ['papers', 'web', 'chat', 'library'] as const;
export type Where = (typeof WHERE)[number];
export const WHERE_WORDS: Record<Where, string> = {
  papers: 'scholarly indexes',
  web: 'the web',
  chat: 'this chat’s papers',
  library: 'your library',
};

/** `proposed` waits for approval; `running` searches and reads; `writing` writes the report; the rest are ends. */
export const PHASES = [
  'proposed',
  'running',
  'writing',
  'complete',
  'stopped',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type ResearchPhase = (typeof PHASES)[number];
export const ENDED: ReadonlySet<ResearchPhase> = new Set([
  'complete',
  'stopped',
  'failed',
  'cancelled',
  'interrupted',
]);

export const STEP_STATES = [
  'pending',
  'searching',
  'reading',
  'noting',
  'done',
  'failed',
  'skipped',
] as const;
export type StepState = (typeof STEP_STATES)[number];

export interface ResearchStep {
  id: string;
  question: string;
  where: Where[];
  state: StepState;
  /** 0 for a planned step; 1, 2, … for a follow-up added in that round. */
  round: number;
  /** The step whose notes showed the gap a follow-up looks into. */
  parent: string | null;
  /** Why it failed or was skipped, or what it found, in a sentence. */
  note: string | null;
  /** Sources read for it. */
  read: number;
}

export type SourceKind = 'web' | 'paper' | 'pdf' | 'recording' | 'library';
export type SourceRead = 'page' | 'pdf' | 'abstract' | 'snippet' | 'passage';

export interface ResearchSource {
  label: string;
  kind: SourceKind;
  title: string;
  url: string | null;
  site: string;
  date: string | null;
  snippet: string;
  flagged: string | null;
  read: SourceRead;
  /** The step it was read for. */
  step: string;
  paper: FoundPaper | null;
  /** A passage of a PDF in the chat: where it is, so its chip opens the reader there. */
  pdf_id: string | null;
  page: number | null;
  start: number | null;
  end: number | null;
  /** A stretch of a recording's transcript in the chat: the recording and when the stretch starts and ends, in milliseconds, so its chip plays it from there. Absent on runs stored before recordings were read. */
  recording_id?: string | null;
  start_ms?: number | null;
  end_ms?: number | null;
}

export interface SkippedSource {
  title: string;
  url: string | null;
  kind: SourceKind | 'search';
  /** robots, too_large, unreadable, failed, timeout, blocked, address, ceiling, search_failed, time, stopped */
  reason: string;
  message: string;
  step: string;
}

export interface Finding {
  text: string;
  labels: string[];
}

export interface StepNote {
  step: string;
  findings: Finding[];
  gaps: string[];
}

export interface ResearchRecord {
  v: 1;
  phase: ResearchPhase;
  question: string;
  title: string;
  asked_by: { id: string; name: string };
  /** Who answers: the provider and model the person asked for (asked again at approval), and what they resolved to. */
  model: {
    provider: string;
    provider_name: string;
    model: string;
    name: string;
    source: string;
    requested_provider: string | null;
    requested_model: string | null;
  };
  plan: { id: string; name: string };
  ceilings: ResearchCeilings;
  /** Where this run can look (the web only when a search provider is set up). */
  available: Where[];
  steps: ResearchStep[];
  sources: ResearchSource[];
  skipped: SkippedSource[];
  notes: StepNote[];
  /** What the report says remains uncertain, read from its last section. */
  uncertain: string[];
  used: {
    model_calls: number;
    sources: number;
    follow_ups: number;
    rounds: number;
    input_tokens: number;
    output_tokens: number;
  };
  /** The monthly messages taken at approval and given back at the end: `period` is the month's first day. */
  counted: {
    measure: string;
    period: string;
    amount: number;
    returned: number;
  } | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** The last time the server running it wrote it; a run that stops being written is marked interrupted. */
  beat_at: string;
  /** Why it ended as it did, in a sentence. */
  note: string | null;
  /** The web answers came from the development source. */
  development: boolean;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const str = (value: unknown, max: number, fallback = '') =>
  isString(value) ? value.slice(0, max) : fallback;
const strOrNull = (value: unknown, max: number) =>
  isString(value) ? value.slice(0, max) : null;
const int = (value: unknown, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
const intOrNull = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.floor(value)
    : null;
const oneOf = <T extends string>(
  value: unknown,
  options: readonly T[],
  fallback: T,
): T =>
  (options as readonly unknown[]).includes(value) ? (value as T) : fallback;
const array = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The sub-questions as a person edits them, checked: each 3 to 300 characters, searching at least one place this run can look. Returns the steps or a sentence saying what to fix. */
export function checkPlanEdit(
  input: unknown,
  ceilings: ResearchCeilings,
  available: readonly Where[],
): { ok: true; steps: ResearchStep[] } | { ok: false; message: string } {
  const list = array(input);
  if (!list.length)
    return {
      ok: false,
      message: 'Keep at least one sub-question, or cancel the plan.',
    };
  if (list.length > ceilings.sub_questions)
    return {
      ok: false,
      message: `Your plan allows ${ceilings.sub_questions} sub-questions in one run. Remove ${list.length - ceilings.sub_questions === 1 ? 'one' : list.length - ceilings.sub_questions}.`,
    };
  const steps: ResearchStep[] = [];
  for (const [index, entry] of list.entries()) {
    const raw = object(entry);
    const question = str(raw.question, 1_000).replace(/\s+/g, ' ').trim();
    if (
      question.length < MIN_QUESTION_CHARS ||
      question.length > MAX_QUESTION_CHARS
    )
      return {
        ok: false,
        message: `Sub-question ${index + 1} must be between ${MIN_QUESTION_CHARS} and ${MAX_QUESTION_CHARS} characters.`,
      };
    const where = [
      ...new Set(
        array(raw.where).filter((w): w is Where =>
          (WHERE as readonly unknown[]).includes(w),
        ),
      ),
    ].filter((w) => available.includes(w));
    if (!where.length)
      return {
        ok: false,
        message: `Choose where sub-question ${index + 1} looks: ${available.map((w) => WHERE_WORDS[w]).join(', ')}.`,
      };
    steps.push({
      id: `q${index + 1}`,
      question,
      where,
      state: 'pending',
      round: 0,
      parent: null,
      note: null,
      read: 0,
    });
  }
  return { ok: true, steps };
}

function checkStep(value: unknown): ResearchStep | null {
  const s = object(value);
  if (!isString(s.id) || !isString(s.question)) return null;
  return {
    id: s.id.slice(0, 20),
    question: s.question.slice(0, 1_000),
    where: array(s.where).filter((w): w is Where =>
      (WHERE as readonly unknown[]).includes(w),
    ),
    state: oneOf(s.state, STEP_STATES, 'pending'),
    round: int(s.round),
    parent: strOrNull(s.parent, 20),
    note: strOrNull(s.note, 500),
    read: int(s.read),
  };
}

function checkSource(value: unknown): ResearchSource | null {
  const s = object(value);
  if (
    !isString(s.label) ||
    !/^Source \d{1,3}$/.test(s.label) ||
    !isString(s.title)
  )
    return null;
  const kind = oneOf(
    s.kind,
    ['web', 'paper', 'pdf', 'recording', 'library'] as const,
    'web',
  );
  const url =
    isString(s.url) && /^https:\/\//i.test(s.url)
      ? s.url.slice(0, 2_000)
      : null;
  const paper = s.paper
    ? (checkFound({
        label: 'Source 1',
        kind: 'paper',
        title: 'x',
        url: 'https://x',
        paper: s.paper,
      })?.paper ?? null)
    : null;
  return {
    label: s.label,
    kind,
    title: s.title.slice(0, 300),
    url,
    site: str(s.site, 120),
    date: strOrNull(s.date, 10),
    snippet: str(s.snippet, 600),
    flagged: strOrNull(s.flagged, 300),
    read: oneOf(
      s.read,
      ['page', 'pdf', 'abstract', 'snippet', 'passage'] as const,
      'page',
    ),
    step: str(s.step, 20),
    paper,
    pdf_id:
      isString(s.pdf_id) && /^[0-9a-f-]{36}$/i.test(s.pdf_id) ? s.pdf_id : null,
    page: intOrNull(s.page),
    start: intOrNull(s.start),
    end: intOrNull(s.end),
    // Only a stretch of a recording carries its place in one.
    ...(kind === 'recording'
      ? {
          recording_id:
            isString(s.recording_id) && /^[0-9a-f-]{36}$/i.test(s.recording_id)
              ? s.recording_id
              : null,
          start_ms: intOrNull(s.start_ms),
          end_ms: intOrNull(s.end_ms),
        }
      : {}),
  };
}

/** A stored record checked and clipped; null when it is not one. */
export function checkRecord(value: unknown): ResearchRecord | null {
  const r = object(value);
  if (r.v !== 1 || !isString(r.question) || !Array.isArray(r.steps))
    return null;
  const model = object(r.model);
  const plan = object(r.plan);
  const ceilings = object(r.ceilings);
  const used = object(r.used);
  const asked = object(r.asked_by);
  const counted = r.counted ? object(r.counted) : null;
  return {
    v: 1,
    phase: oneOf(r.phase, PHASES, 'interrupted'),
    question: r.question.slice(0, 100_000),
    title: str(r.title, 200, 'Research'),
    asked_by: { id: str(asked.id, 40), name: str(asked.name, 120, 'Someone') },
    model: {
      provider: str(model.provider, 40),
      provider_name: str(model.provider_name, 60),
      model: str(model.model, 200),
      name: str(model.name, 200),
      source: str(model.source, 20),
      requested_provider: strOrNull(model.requested_provider, 40),
      requested_model: strOrNull(model.requested_model, 200),
    },
    plan: { id: str(plan.id, 20, 'free'), name: str(plan.name, 40, 'Free') },
    ceilings: {
      sub_questions: int(ceilings.sub_questions, 1),
      follow_ups: int(ceilings.follow_ups),
      rounds: int(ceilings.rounds),
      sources: int(ceilings.sources),
      model_calls: int(ceilings.model_calls),
      minutes: int(ceilings.minutes, 1),
    },
    available: array(r.available).filter((w): w is Where =>
      (WHERE as readonly unknown[]).includes(w),
    ),
    steps: r.steps
      .map(checkStep)
      .filter((s): s is ResearchStep => s !== null)
      .slice(0, 40),
    sources: array(r.sources)
      .map(checkSource)
      .filter((s): s is ResearchSource => s !== null)
      .slice(0, 80),
    skipped: array(r.skipped)
      .map((entry) => {
        const s = object(entry);
        return isString(s.title)
          ? {
              title: s.title.slice(0, 300),
              url:
                isString(s.url) && /^https:\/\//i.test(s.url)
                  ? s.url.slice(0, 2_000)
                  : null,
              kind: oneOf(
                s.kind,
                [
                  'web',
                  'paper',
                  'pdf',
                  'recording',
                  'library',
                  'search',
                ] as const,
                'web',
              ),
              reason: str(s.reason, 30),
              message: str(s.message, 300),
              step: str(s.step, 20),
            }
          : null;
      })
      .filter((s): s is SkippedSource => s !== null)
      .slice(0, 80),
    notes: array(r.notes)
      .map((entry) => {
        const n = object(entry);
        if (!isString(n.step)) return null;
        return {
          step: n.step.slice(0, 20),
          findings: array(n.findings)
            .map((f) => {
              const finding = object(f);
              return isString(finding.text)
                ? {
                    text: finding.text.slice(0, 800),
                    labels: array(finding.labels)
                      .filter(isString)
                      .filter((l) => /^Source \d{1,3}$/.test(l))
                      .slice(0, 8),
                  }
                : null;
            })
            .filter((f): f is Finding => f !== null)
            .slice(0, 12),
          gaps: array(n.gaps)
            .filter(isString)
            .map((g) => g.slice(0, 300))
            .slice(0, 3),
        };
      })
      .filter((n): n is StepNote => n !== null)
      .slice(0, 40),
    uncertain: array(r.uncertain)
      .filter(isString)
      .map((u) => u.slice(0, 500))
      .slice(0, 12),
    used: {
      model_calls: int(used.model_calls),
      sources: int(used.sources),
      follow_ups: int(used.follow_ups),
      rounds: int(used.rounds),
      input_tokens: int(used.input_tokens),
      output_tokens: int(used.output_tokens),
    },
    counted:
      counted && isString(counted.measure) && isString(counted.period)
        ? {
            measure: counted.measure.slice(0, 30),
            period: counted.period.slice(0, 30),
            amount: int(counted.amount),
            returned: int(counted.returned),
          }
        : null,
    created_at: str(r.created_at, 40),
    started_at: strOrNull(r.started_at, 40),
    ended_at: strOrNull(r.ended_at, 40),
    beat_at: str(r.beat_at, 40),
    note: strOrNull(r.note, 600),
    development: r.development === true,
  };
}

/** The block, shortened until it fits: snippets first, then the notes' findings, then the skipped list. */
export function researchBlock(record: ResearchRecord): string {
  let shaped = record;
  let block = fencedJson(RESEARCH_FENCE, shaped);
  const steps: ((r: ResearchRecord) => ResearchRecord)[] = [
    (r) => ({
      ...r,
      sources: r.sources.map((s) => ({
        ...s,
        snippet: s.snippet.slice(0, 200),
      })),
    }),
    (r) => ({
      ...r,
      notes: r.notes.map((n) => ({
        ...n,
        findings: n.findings
          .slice(0, 4)
          .map((f) => ({ ...f, text: f.text.slice(0, 300) })),
      })),
    }),
    (r) => ({ ...r, skipped: r.skipped.slice(0, 20) }),
    (r) => ({
      ...r,
      sources: r.sources.map((s) => ({ ...s, snippet: '' })),
      notes: [],
    }),
    (r) => ({
      ...r,
      sources: r.sources.map((s) => ({
        ...s,
        title: s.title.slice(0, 120),
        url: s.url && s.url.length > 300 ? null : s.url,
      })),
      skipped: r.skipped.slice(0, 10).map((s) => ({ ...s, url: null })),
    }),
  ];
  for (const shrink of steps) {
    if (block.length <= MAX_BLOCK_CHARS) break;
    shaped = shrink(shaped);
    block = fencedJson(RESEARCH_FENCE, shaped);
  }
  return block;
}

/** The record stored in a reply, checked; null for a reply without one. */
export function readResearch(content: string): ResearchRecord | null {
  const json = blockJson(content, RESEARCH_FENCE);
  if (json === null) return null;
  try {
    return checkRecord(JSON.parse(json));
  } catch {
    return null;
  }
}

/** The text before the block. */
export function researchText(content: string): string {
  return withoutBlocks(content, [RESEARCH_FENCE], false).trim();
}

/** A stored run: its text, then its block. */
export function withResearch(text: string, record: ResearchRecord): string {
  const body = inertBlocks(text).trim();
  return body ? `${body}\n\n${researchBlock(record)}` : researchBlock(record);
}

const whereWords = (where: readonly Where[]) =>
  where.map((w) => WHERE_WORDS[w]).join(', ');

/** The plan as text: what the message says while it waits, and what a model reads of it later. */
export function planMarkdown(
  record: Pick<ResearchRecord, 'title' | 'steps'>,
): string {
  const planned = record.steps.filter((step) => step.round === 0);
  return [
    `**Research plan: ${record.title}**`,
    '',
    ...planned.map(
      (step, index) =>
        `${index + 1}. ${step.question} (${whereWords(step.where)})`,
    ),
  ].join('\n');
}

/** The findings so far, as a report written without a model: what a stopped, failed, or interrupted run keeps. Empty when nothing was noted: the run's own note says how it ended, and the reply's text holds only what was found. */
export function findingsMarkdown(record: ResearchRecord): string {
  const parts: string[] = [];
  for (const step of record.steps) {
    const note = record.notes.find((n) => n.step === step.id);
    if (!note?.findings.length) continue;
    parts.push(`### ${step.question}`, '');
    for (const finding of note.findings)
      parts.push(
        `- ${finding.text}${finding.labels.length ? ` ${finding.labels.map((l) => `[${l}]`).join(' ')}` : ''}`,
      );
    parts.push('');
  }
  if (!parts.length) return '';
  return [`## ${record.title}`, '', ...parts].join('\n').trim();
}

/** What an ended run keeps as its text: the part of the report that was written, then the findings it came from; either alone when the other is empty. */
export function keptMarkdown(report: string, record: ResearchRecord): string {
  return [report.trim(), findingsMarkdown(record)]
    .filter(Boolean)
    .join('\n\n---\n\n');
}

/** What a step that read nothing says of itself: whether its search found nothing, or found results none of which could be read (each is in the skipped list with its reason) or were tried (the source ceiling). */
export function nothingReadNote(found: number, tried: number): string {
  if (!found) return 'No results.';
  const results = found === 1 ? '1 result' : `${found} results`;
  return tried ? `${results}, none readable.` : `${results}, none read.`;
}

/** The uncertain points of a report: the items of its last section when that section is about what remains uncertain or open. */
export function uncertainOf(report: string): string[] {
  const sections = report.split(/^##\s+/m);
  const last = sections[sections.length - 1] ?? '';
  if (
    !/^(what remains|open|uncertain|limitations|what is (still )?unclear)/i.test(
      last.trim(),
    )
  )
    return [];
  return last
    .split('\n')
    .slice(1)
    .map((line) => line.replace(/^\s*[-*\d.)]+\s*/, '').trim())
    .filter((line) => line.length > 3)
    .slice(0, 12);
}

/** A source as one line of the list a copied or saved report carries. */
export function sourceLine(source: ResearchSource): string {
  const where =
    source.kind === 'pdf'
      ? `${source.site}${source.page ? `, page ${source.page}` : ''}`
      : source.kind === 'recording'
        ? `${source.site}, ${clock(source.start_ms ?? 0)}`
        : [source.site, source.date].filter(Boolean).join(', ');
  return `- [${source.label}] ${source.title}${where ? ` (${where})` : ''}${source.url ? ` ${source.url}` : ''}`;
}

/** A run as plain Markdown for a note, a copy, or an export: the report, then what was read, what was skipped and why, and what remains uncertain is already a section of the report. */
export function researchMarkdown(content: string): string {
  const record = readResearch(content);
  const text = researchText(content);
  if (!record) return text;
  const parts = [record.note ? `_${record.note}_\n\n${text}` : text];
  if (record.sources.length)
    parts.push('', '## Sources read', '', ...record.sources.map(sourceLine));
  if (record.skipped.length)
    parts.push(
      '',
      '## Skipped',
      '',
      ...record.skipped.map(
        (s) => `- ${s.title}${s.url ? ` ${s.url}` : ''}: ${s.message}`,
      ),
    );
  return parts.join('\n').trim();
}
