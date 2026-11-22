/**
 * The words and shapes of a fusion, pure (no Nest, no Prisma), so the service, its tests, and the frontend's test read the same rules. A fusion asks several models the same question, numbers each draft's claims, hands the drafts to a final model that marks which drafts support each claim, checks those marks against the drafts it was given, and stores one ordinary assistant message: the fused answer, then one fenced `fusion` block (JSON) that records who drafted, what each draft said, and how the support marks checked out, so the comparison survives a reload with no column of its own.
 */
import { blockJson, inertBlocks, withoutBlocks } from '../stored-block';

/** The letters drafts are labelled with, in order; a fusion has at most this many drafts. */
export const DRAFT_LABELS = ['A', 'B', 'C', 'D'] as const;
export type DraftLabel = (typeof DRAFT_LABELS)[number];
export const MAX_DRAFTS = DRAFT_LABELS.length;
export const MIN_DRAFTS = 2;

/** The stored block's fence name, and the fence the final model writes a disagreement in. */
export const FUSION_FENCE = 'fusion';
export const DISAGREEMENT_FENCE = 'disagreement';

/** Most claims read from one draft, and the longest one claim is kept (for the final model and in the stored block). */
export const MAX_CLAIMS = 40;
export const MAX_CLAIM_CHARS = 1_200;
const STORED_CLAIM_CHARS = 600;
/** The stored block is kept under this many characters: drafts are shortened evenly until it fits. */
export const MAX_BLOCK_CHARS = 60_000;
const STORED_DRAFT_CHARS = 16_000;

/** What each drafting model is told, after the usual instructions. */
export const DRAFT_INSTRUCTIONS = [
  'You are one of several models answering this question independently; another model will compare the answers and write the final one. Write your own complete answer.',
  'Structure it as a numbered list of claims or steps (1., 2., 3., and so on), one idea each, each understandable on its own, in the order the reasoning goes. Put every claim that matters in the list, the final result included. A short sentence before the list and after it is fine.',
  'Keep [Source n] citations exactly as instructed above. Do not draw figures or write fenced blocks for them; describe them in words.',
].join('\n\n');

/** What the final model is told, after the usual instructions. */
export const FINAL_INSTRUCTIONS = [
  'You are writing the final answer from drafts that several models wrote independently for this question. The drafts follow the question, each labelled with a letter (Draft A, Draft B, and so on) and the model that wrote it, and each draft’s claims are numbered with its letter (A1, A2, and so on). No draft is more trustworthy because of who wrote it: judge each claim on its merits.',
  'Write one answer for the person, in your own words, as if answering directly:',
  '1. After each main claim or step of your answer, add a support mark listing every draft claim that states the same thing, by letter and number: [Support: A2, B1, C3]. Cite only claims that appear in the drafts below, and only when they really state the same thing; never invent agreement. When no draft states it (something you added), write [Support: none].',
  [
    '2. Where the drafts disagree on something that matters, say so in a block like this, then go on with the answer:',
    '```disagreement',
    'On: what they disagree about, in a few words',
    'A3: what draft A says, briefly',
    'B2, C4: what drafts B and C say, briefly',
    'Sided with: B2, C4',
    'Why: the reason, in a sentence or two',
    '```',
    'Put each side on its own line, starting with the claims that make that side. If you cannot tell which side is right, write "Sided with: neither" and say in "Why" what would settle it.',
  ].join('\n'),
  '3. Keep [Source n] citations to the papers exactly as the passages give them; never renumber them, and never cite a source that was not offered.',
  '4. Do not mention drafts, letters, or claim numbers in your prose: the marks and blocks carry them.',
].join('\n\n');

export interface Claim {
  /** 1-based, in the order the draft makes them. */
  n: number;
  text: string;
}

const ITEM = /^ {0,3}(\d{1,3})[.)]\s+(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}\s/;

/** A draft's claims: its top-level numbered items in order (the model's own numbers are not trusted; a second list carries on counting), or, for a draft with no numbered list, its paragraphs. Fenced code inside an item stays with it. */
export function parseClaims(text: string): Claim[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const items: string[][] = [];
  let current: string[] | null = null;
  let fence: string | null = null;
  let blank = false;
  for (const line of lines) {
    const opens = FENCE.exec(line);
    if (fence) {
      current?.push(line);
      if (opens && opens[1][0] === fence[0] && opens[1].length >= fence.length)
        fence = null;
      continue;
    }
    if (opens) {
      fence = opens[1];
      if (current && (blank ? /^\s{2,}/.test(line) : true)) current.push(line);
      else current = null;
      blank = false;
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      current = [item[2]];
      items.push(current);
      blank = false;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      continue;
    }
    if (current && !HEADING.test(line) && (!blank || /^\s{2,}/.test(line))) {
      if (blank) current.push('');
      current.push(line.trim());
      blank = false;
      continue;
    }
    current = null;
    blank = false;
  }
  let claims = items.map((item) => item.join('\n').trim()).filter(Boolean);
  if (!claims.length)
    claims = text
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(
        (paragraph) =>
          paragraph && !HEADING.test(paragraph) && !FENCE.test(paragraph),
      );
  return claims.slice(0, MAX_CLAIMS).map((claim, index) => ({
    n: index + 1,
    text: clip(claim, MAX_CLAIM_CHARS),
  }));
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** A rough token count, as the chat's own (about 3.5 characters a token). */
const tokens = (text: string) => Math.ceil(text.length / 3.5);

export interface DraftForFinal {
  label: DraftLabel;
  modelName: string;
  claims: Claim[];
}

/** One draft as the final model reads it: its heading, then its claims labelled A1, A2, and so on, as many whole claims as fit in `maxChars`, with a line saying what was left out. */
export function renderDraft(
  draft: DraftForFinal,
  maxChars = Infinity,
): { text: string; offered: number } {
  const head = `### Draft ${draft.label} (${draft.modelName})`;
  const lines = [head];
  let used = head.length;
  let offered = 0;
  for (const claim of draft.claims) {
    const line = `${draft.label}${claim.n}. ${claim.text}`;
    if (used + line.length + 2 > maxChars && offered > 0) break;
    lines.push(line);
    used += line.length + 2;
    offered += 1;
  }
  if (offered < draft.claims.length)
    lines.push(
      `(The rest of this draft, claims ${draft.label}${offered + 1} to ${draft.label}${draft.claims.length}, was left out to fit.)`,
    );
  return { text: lines.join('\n\n'), offered };
}

/** The drafts for the final model within `budgetTokens`, shared fairly: each draft gets an equal share, and what a short draft does not use goes to the longer ones, so no draft is kept whole while another is cut to nothing. Returns each draft's text and how many of its claims were given. */
export function fitDrafts(
  drafts: DraftForFinal[],
  budgetTokens: number,
): { label: DraftLabel; text: string; offered: number; trimmed: boolean }[] {
  const full = drafts.map((draft) => renderDraft(draft));
  const order = full
    .map((entry, index) => ({ index, size: tokens(entry.text) }))
    .sort((a, b) => a.size - b.size);
  const share = new Array<number>(drafts.length).fill(0);
  let left = Math.max(0, budgetTokens);
  order.forEach((entry, at) => {
    const fair = Math.floor(left / (order.length - at));
    share[entry.index] = Math.min(entry.size, fair);
    left -= share[entry.index];
  });
  return drafts.map((draft, index) => {
    if (tokens(full[index].text) <= share[index])
      return {
        label: draft.label,
        text: full[index].text,
        offered: full[index].offered,
        trimmed: false,
      };
    const cut = renderDraft(draft, Math.floor(share[index] * 3.5));
    return {
      label: draft.label,
      text: cut.text,
      offered: cut.offered,
      trimmed: true,
    };
  });
}

/** The drafts as the text that follows the question in the final model's message. */
export function draftsText(fitted: { text: string }[]): string {
  return [
    'Drafts written independently for this question:',
    ...fitted.map((draft) => draft.text),
  ].join('\n\n');
}

/** A mark never holds an opening bracket, so reading one stops at the next: a line of marks that never close is read once, not once from each. */
export const SUPPORT_MARK = /\[Support:\s*([^\][\n]*)\]/g;
const REF = /^([A-D])(\d{1,3})$/;

export interface SupportCheck {
  /** The answer with every mark cut down to the claims that exist: `[Support: ?]` where none was left, `[Support: none]` kept as written. */
  text: string;
  /** References read, references that named no claim given to the final model (dropped), marks left with none (unverifiable), and marks that said none (the final model's own). */
  checked: number;
  dropped: number;
  unverifiable: number;
  own: number;
  marks: number;
}

/** Keeps the references in `refs` that name a claim given to the final model; returns them, sorted and without repeats, and how many were dropped. */
function keepRefs(
  refs: string[],
  offered: Partial<Record<string, number>>,
): { kept: string[]; dropped: number } {
  const kept = new Set<string>();
  let dropped = 0;
  for (const ref of refs) {
    const match = REF.exec(ref.trim().toUpperCase());
    const count = match ? offered[match[1]] : undefined;
    if (match && count && Number(match[2]) >= 1 && Number(match[2]) <= count)
      kept.add(`${match[1]}${Number(match[2])}`);
    else dropped += 1;
  }
  const sorted = [...kept].sort(
    (a, b) =>
      a.charCodeAt(0) - b.charCodeAt(0) ||
      Number(a.slice(1)) - Number(b.slice(1)),
  );
  return { kept: sorted, dropped };
}

const splitRefs = (list: string) =>
  list
    .replace(/\band\b/gi, ',')
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);

/** Checks every support mark and disagreement block in the final model's answer against the claims it was given (`offered`: claims given per draft letter), on the server: a reference to a claim that does not exist is dropped and counted, and a mark or side left with none is marked unverifiable rather than trusted. */
export function checkSupport(
  answer: string,
  offered: Partial<Record<string, number>>,
): SupportCheck {
  const result: SupportCheck = {
    text: '',
    checked: 0,
    dropped: 0,
    unverifiable: 0,
    own: 0,
    marks: 0,
  };
  const markLine = (line: string) =>
    line.replace(SUPPORT_MARK, (_whole, list: string) => {
      result.marks += 1;
      if (/^\s*none\s*$/i.test(list)) {
        result.own += 1;
        return '[Support: none]';
      }
      const refs = splitRefs(list);
      result.checked += refs.length;
      const { kept, dropped } = keepRefs(refs, offered);
      result.dropped += dropped;
      if (!kept.length) {
        result.unverifiable += 1;
        return '[Support: ?]';
      }
      return `[Support: ${kept.join(', ')}]`;
    });
  const out: string[] = [];
  let fence: string | null = null;
  let disagreement = false;
  for (const line of answer.split('\n')) {
    const opens = FENCE.exec(line);
    if (fence) {
      if (
        opens &&
        opens[1][0] === fence[0] &&
        opens[1].length >= fence.length
      ) {
        fence = null;
        disagreement = false;
        out.push(line);
        continue;
      }
      out.push(disagreement ? checkSide(line) : line);
      continue;
    }
    if (opens) {
      fence = opens[1];
      disagreement =
        line
          .slice(line.indexOf(opens[1]) + opens[1].length)
          .trim()
          .toLowerCase() === DISAGREEMENT_FENCE;
      out.push(line);
      continue;
    }
    out.push(markLine(line));
  }
  result.text = out.join('\n');
  return result;

  function checkSide(line: string): string {
    const sided = /^(\s*Sided with:\s*)(.*)$/i.exec(line);
    if (sided) {
      if (/^\s*neither\s*$/i.test(sided[2])) return line;
      const refs = splitRefs(sided[2]);
      result.checked += refs.length;
      const { kept, dropped } = keepRefs(refs, offered);
      result.dropped += dropped;
      if (!kept.length) result.unverifiable += 1;
      return `${sided[1]}${kept.length ? kept.join(', ') : '?'}`;
    }
    const side =
      /^(\s*)([A-Da-d]\d{1,3}(?:\s*(?:,|and)\s*[A-Da-d]\d{1,3})*)\s*:\s*(.*)$/.exec(
        line,
      );
    if (!side) return line;
    const refs = splitRefs(side[2]);
    result.checked += refs.length;
    const { kept, dropped } = keepRefs(refs, offered);
    result.dropped += dropped;
    if (!kept.length) result.unverifiable += 1;
    return `${side[1]}${kept.length ? kept.join(', ') : '?'}: ${side[3]}`;
  }
}

/** How a draft ended. `left_out` never started (its context was too small); `stopped` was cut short by the person. */
export type DraftStatus =
  'complete' | 'failed' | 'timeout' | 'empty' | 'stopped' | 'left_out';

export interface StoredDraft {
  label: DraftLabel;
  provider: string;
  provider_name: string;
  model: string;
  name: string;
  status: DraftStatus;
  /** Why it was left out or failed, in a sentence; how much of the conversation it saw when that was trimmed. */
  note: string | null;
  text: string;
  /** The stored text was shortened to keep the block small. */
  cut: boolean;
  claims: string[];
  /** Claims the final model was given (fewer than `claims` when the drafts were trimmed to fit it). */
  offered: number;
  input_tokens: number;
  output_tokens: number;
  /** When it started and ended, in milliseconds from the start of the fusion. */
  start_ms: number;
  end_ms: number;
}

/** `fused`: the final model wrote the answer from two or more drafts. `single`: only one draft survived, so it is the answer as that model wrote it. `none`: nothing was fused (stopped, or every draft failed). */
export type FusionMode = 'fused' | 'single' | 'none';

export interface FusionRecord {
  v: 1;
  source: string;
  mode: FusionMode;
  /** Why the answer is one model's own, or why nothing was fused. */
  note: string | null;
  writer: {
    provider: string;
    provider_name: string;
    model: string;
    name: string;
  };
  drafts: StoredDraft[];
  support: {
    checked: number;
    dropped: number;
    unverifiable: number;
    own: number;
    marks: number;
  };
  /** Model calls made, with their tokens added up. */
  calls: number;
  input_tokens: number;
  output_tokens: number;
  /** When the final model started and ended, from the start of the fusion; null when it was not called. */
  final_start_ms: number | null;
  final_end_ms: number | null;
}

/** The stored block: the record as one line of JSON in a `fusion` fence, its backticks escaped so a draft's own code fence cannot end it. Drafts are shortened evenly until the block is under MAX_BLOCK_CHARS. */
export function fusionBlock(record: FusionRecord): string {
  const shape = (draftChars: number): FusionRecord => ({
    ...record,
    drafts: record.drafts.map((draft) => {
      const cut = draft.text.length > draftChars;
      return {
        ...draft,
        text: cut
          ? `${draft.text.slice(0, draftChars).trimEnd()}…`
          : draft.text,
        cut: draft.cut || cut,
        claims: draft.claims
          .slice(0, MAX_CLAIMS)
          .map((claim) => clip(claim, STORED_CLAIM_CHARS)),
      };
    }),
  });
  let chars = STORED_DRAFT_CHARS;
  let json: string;
  for (;;) {
    json = JSON.stringify(shape(chars)).replace(/`/g, '\\u0060');
    if (json.length <= MAX_BLOCK_CHARS || chars <= 500) break;
    chars = Math.floor(chars * 0.7);
  }
  return `\`\`\`${FUSION_FENCE}\n${json}\n\`\`\``;
}

/** The record stored in a reply, or null for a reply that is not a fusion (or whose block cannot be read). */
export function readFusion(content: string): FusionRecord | null {
  const json = blockJson(content, FUSION_FENCE);
  if (json === null) return null;
  try {
    const record = JSON.parse(json) as FusionRecord;
    return record && record.v === 1 && Array.isArray(record.drafts)
      ? record
      : null;
  } catch {
    return null;
  }
}

/** A stored reply as text: the fused answer and its block, the block after the answer. */
export function withFusion(answer: string, record: FusionRecord): string {
  const text = inertBlocks(answer).trim();
  return text ? `${text}\n\n${fusionBlock(record)}` : fusionBlock(record);
}

/** A reply as a model reads it in a following question: the stored block left out, the support marks dropped, and each disagreement block as a plain paragraph. A reply that is not a fusion comes back unchanged. */
export function fusionForModel(content: string): string {
  if (!content.includes('```fusion') && !content.includes('[Support:'))
    return content;
  return withoutBlocks(content, [FUSION_FENCE], false)
    .replace(/ ?\[Support:[^\][\n]*\]/g, '')
    .replace(
      /```disagreement\n([\s\S]*?)\n```/g,
      (_whole, body: string) =>
        `The models disagreed. ${body
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .join(' ')}`,
    )
    .trim();
}
