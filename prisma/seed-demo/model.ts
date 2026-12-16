/**
 * The shapes the demonstration seed's content is written in, and the two rules every row follows: its id comes from a stable key (so a second run finds the row it wrote, and `--reset` can find every row it wrote), and its time is counted back from the moment the seed runs (so the world always looks recently used). Pure: no Prisma, no Nest, nothing that touches a database, so a check can import the content and read every block in it.
 */
import { createHash } from 'node:crypto';

/** Every id this seed derives starts with these eight characters, so its rows can be recognised by eye in any table. The rest is a hash of the row's key, shaped as a version 4 UUID. */
export const DEMO_ID_PREFIX = 'de5eed00';

export function demoId(key: string): string {
  const h = createHash('sha256').update(`axya-demo:${key}`).digest('hex');
  const variant = ['8', '9', 'a', 'b'][parseInt(h[16], 16) % 4];
  return `${DEMO_ID_PREFIX}-${h.slice(0, 4)}-4${h.slice(4, 7)}-${variant}${h.slice(7, 10)}-${h.slice(10, 22)}`;
}

/** The fixed ids of the accounts the browser harness signs in as (its mint.mjs names them): Noether 1, Gauss 2, Riemann 3, and the tester 9. They are the seed's own rows like any other, but `--reset` leaves them. */
export const fixedId = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export const TESTER = 'razz';
export const TESTER_ID = fixedId(9);

export type PlanId = 'free' | 'pro' | 'max' | 'ultra';

export interface DemoPerson {
  key: string;
  full_name: string;
  username: string;
  email: string;
  bio: string;
  plan: PlanId;
  /** active unless said; past_due is a renewal whose payment failed, which falls back to Free. */
  status?: 'active' | 'past_due';
  interval?: 'month' | 'year';
  /** What a month of the plan costs them, when it is not the list price (a student's half price). */
  price?: number;
  /** Days before the run that they joined, subscribed (paid plans), and were last active. */
  joinedDaysAgo: number;
  subscribedDaysAgo?: number;
  activeDaysAgo: number;
  twoFactor?: boolean;
  /** Signed-in devices to show in their sessions list. */
  sessions?: number;
  /** One of the harness accounts, with its fixed id. */
  id?: string;
}

/** Who pays for an answer: Axya's keys (the person's plan), or their own key with one provider. */
export interface Route {
  source: 'platform' | 'own';
  provider: string;
  model: string;
}

/** One call to a model made for a reply that is more than one call (a research run: its plan, a note per sub-question, and the report). */
export interface DemoCall {
  provider: string;
  model: string;
  input: number;
  output: number;
  ms: number;
}

/** A reply as stored. Unless `route` names one, Axya's standard model answers. */
export interface DemoReply {
  text: string;
  status?: 'complete' | 'stopped' | 'failed';
  route?: Route;
  /** Seconds after the question that the reply ended. */
  seconds?: number;
  /** For a reply whose stored text records its own times (a research run): the text, given when the question was asked and when the reply ended. */
  render?: (asked: Date, ended: Date) => string;
  /** The model calls it was made of, when it was more than one; a fused reply's are read from its block. */
  calls?: DemoCall[];
}

/** A passage quoted from the reader with a question, found at seed time by a phrase on a page of the chat's paper. */
export interface DemoQuote {
  paper: string;
  page: number;
  phrase: string;
  /** Quote the passage this many characters long from the phrase (the person's selection). */
  length?: number;
}

export interface DemoTurn {
  /** The person's question. */
  q: string;
  /** Who asked, by key; the chat's owner by default. */
  by?: string;
  /** The reply, or every version of it when it was answered again (the last is the one shown). */
  a: string | DemoReply | DemoReply[];
  /** The question was edited after it was sent. */
  edited?: boolean;
  /** Minutes after the turn before it (or after the chat began, for the first). */
  after?: number;
  /** Passages quoted from the reader with the question. */
  quotes?: DemoQuote[];
  /** Panels of the chat attached to the question, by key, with the selected text when only part was. */
  panels?: { key: string; selection?: string }[];
  /** A reply grounded in the chat's papers: each `{{cite:phrase}}` in the reply becomes [Source n] for the passage of the chat's papers that contains the phrase, found with the app's retrieval at seed time. */
  cites?: boolean;
}

export type PanelKind = 'note' | 'graph' | 'whiteboard' | 'code';

export interface DemoPanelVersion {
  by: string;
  content: Record<string, unknown>;
  /** Days before the run. */
  day: number;
}

export interface DemoPanel {
  key: string;
  type: PanelKind;
  title: string;
  /** Oldest first; the last is current. */
  versions: DemoPanelVersion[];
  trashed?: { day: number; by: string };
}

export interface DemoChat {
  key: string;
  title: string;
  owner: string;
  project?: string;
  /** Others in the chat besides its owner and the askers. */
  people?: string[];
  /** Days before the run that the chat began. */
  day: number;
  /** Written here; a chat whose turns need the app's own work first (a recording, a linked source, a scan) has its turns written by extras-seed.ts and none here. */
  turns: DemoTurn[];
  panels?: DemoPanel[];
  /** People who starred it. */
  stars?: string[];
  /** Moved to the trash this many days before the run; a project chat trashed on its own leaves the project and remembers it. */
  trashed?: { day: number; by?: string };
  /** arXiv papers brought into the chat, by their key in papers.ts. */
  papers?: string[];
}

export interface DemoProject {
  key: string;
  title: string;
  description: string;
  instructions: string;
  owner: string;
  /** Days before the run that it was made. */
  day: number;
  members: { who: string; role: 'admin' | 'editor' | 'viewer'; day?: number }[];
  stars?: string[];
  trashed?: { day: number };
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A reply's versions whatever form it was written in. */
export function repliesOf(turn: DemoTurn): DemoReply[] {
  const a = turn.a;
  if (typeof a === 'string') return [{ text: a }];
  return Array.isArray(a) ? a : [a];
}

/** A fenced block, so content reads as Markdown with the fence on its own lines. */
export const fence = (kind: string, body: string | object) =>
  `\`\`\`${kind}\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``;
