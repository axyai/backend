/**
 * Small builders the chat modules write with: turns, answer artifacts as fenced blocks, panel contents in each kind's stored format (backend/src/panels/panel-content.ts), and a fused reply in the shape the Fusion service stores (backend/src/ai/fusion/fusion-format.ts), with its claims and support marks counted by that module's own functions. Pure.
 */
import {
  checkSupport,
  parseClaims,
  withFusion,
  type FusionRecord,
  type StoredDraft,
} from '../../../src/ai/fusion/fusion-format';
import { modelName } from '../../../src/ai/model-name';
import {
  fence,
  type DemoChat,
  type DemoPanel,
  type DemoPanelVersion,
  type DemoReply,
  type DemoTurn,
  type Route,
} from '../model';

export { fence };

/* ---------- Chats and turns ---------- */

export const chat = (c: DemoChat): DemoChat => c;
export const turn = (
  q: string,
  a: DemoTurn['a'],
  more: Partial<DemoTurn> = {},
): DemoTurn => ({ q, a, ...more });
export const stopped = (text: string): DemoReply => ({
  text,
  status: 'stopped',
});

/* ---------- Artifacts ---------- */

export const plot = (spec: object) => fence('plot', spec);
export const table = (spec: {
  caption?: string;
  columns: (string | { label: string; unit?: string })[];
  rows: (string | number | null)[][];
}) => fence('table', spec);
export const lean = (source: string) => fence('lean', source);
export const truthTable = (...formulas: string[]) =>
  fence('truth-table', formulas.join('\n'));
export const fitch = (lines: string) => fence('fitch', lines);
export const quantum = (qasm: string) => fence('quantum', qasm);
export const mermaid = (s: string) => fence('mermaid', s);

/* ---------- Panels ---------- */

type Inline = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
};

/** Inline text with $math$ and **bold** as the note editor stores it. */
function inline(text: string): Inline[] {
  const out: Inline[] = [];
  const parts = text.split(/(\$[^$]+\$|\*\*[^*]+\*\*)/g).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2)
      out.push({ type: 'inlineMath', attrs: { latex: part.slice(1, -1) } });
    else if (part.startsWith('**') && part.endsWith('**'))
      out.push({
        type: 'text',
        text: part.slice(2, -2),
        marks: [{ type: 'bold' }],
      });
    else out.push({ type: 'text', text: part });
  }
  return out;
}

/** A note's document from a small Markdown: `#` headings, `$$` display formulas on their own lines, `- ` and `1. ` lists, ```` ``` ```` code, and paragraphs. */
export function noteDoc(markdown: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  const blocks = markdown.trim().split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const head = /^(#{1,3})\s+(.*)$/.exec(lines[0]);
    if (head && lines.length === 1) {
      content.push({
        type: 'heading',
        attrs: { level: head[1].length },
        content: inline(head[2]),
      });
    } else if (block.startsWith('$$') && block.endsWith('$$')) {
      content.push({
        type: 'blockMath',
        attrs: { latex: block.slice(2, -2).trim() },
      });
    } else if (block.startsWith('```')) {
      const language = lines[0].slice(3).trim();
      content.push({
        type: 'codeBlock',
        attrs: { language: language || null },
        content: [{ type: 'text', text: lines.slice(1, -1).join('\n') }],
      });
    } else if (lines.every((l) => /^- /.test(l))) {
      content.push({
        type: 'bulletList',
        content: lines.map((l) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: inline(l.slice(2)) }],
        })),
      });
    } else if (lines.every((l) => /^\d+\. /.test(l))) {
      content.push({
        type: 'orderedList',
        attrs: { start: 1 },
        content: lines.map((l) => ({
          type: 'listItem',
          content: [
            { type: 'paragraph', content: inline(l.replace(/^\d+\. /, '')) },
          ],
        })),
      });
    } else if (lines.every((l) => /^- \[[ x]\] /.test(l))) {
      content.push({
        type: 'taskList',
        content: lines.map((l) => ({
          type: 'taskItem',
          attrs: { checked: l[3] === 'x' },
          content: [{ type: 'paragraph', content: inline(l.slice(6)) }],
        })),
      });
    } else {
      content.push({ type: 'paragraph', content: inline(lines.join(' ')) });
    }
  }
  return { type: 'doc', content };
}

export const noteContent = (markdown: string) => ({
  format: 'axya.note',
  version: 1,
  doc: noteDoc(markdown),
});

const HUES = ['blue', 'red', 'green', 'purple', 'amber', 'teal', 'pink'];
type GraphItem =
  | string
  | {
      text: string;
      min?: number;
      max?: number;
      step?: number;
      from?: number;
      to?: number;
      hue?: string;
      hidden?: boolean;
    };

/** A graph: its view and one line per expression as typed, sliders and parametric ranges where given. */
export function graphContent(
  view: [number, number, number, number],
  items: GraphItem[],
) {
  return {
    format: 'axya.graph',
    version: 1,
    view: { xmin: view[0], xmax: view[1], ymin: view[2], ymax: view[3] },
    items: items.map((item, i) => {
      const entry = typeof item === 'string' ? { text: item } : item;
      const isSlider = /^[a-zA-Z]\w*\s*=\s*-?[\d.]+$/.test(entry.text.trim());
      return {
        id: `g${i + 1}`,
        ...(isSlider ? {} : { hue: entry.hue ?? HUES[i % HUES.length] }),
        ...entry,
      };
    }),
  };
}

export const codeContent = (language: string, source: string) => ({
  format: 'axya.code',
  version: 1,
  language,
  source,
});

/* Whiteboard objects in the canvas's own shapes (frontend/lib/eigennote/canvas). */
type XY = { x: number; y: number };
let boardCounter = 0;
export function boardShape(
  shape: string,
  start: XY,
  end: XY,
  more: Record<string, unknown> = {},
) {
  boardCounter += 1;
  return {
    id: `shape-${boardCounter}`,
    kind: 'shape',
    shape,
    start,
    end,
    color: '#1f2937',
    fill: 'transparent',
    width: 2,
    dash: null,
    startCap: 'nothing',
    endCap: shape === 'arrow' ? 'arrow' : 'nothing',
    sides: 6,
    backLines: true,
    flipX: false,
    flipY: false,
    locked: false,
    ...more,
  };
}
export function boardText(
  x: number,
  y: number,
  text: string,
  more: Record<string, unknown> = {},
) {
  boardCounter += 1;
  const lines = text.split('\n');
  return {
    id: `text-${boardCounter}`,
    kind: 'text',
    x,
    y,
    text,
    fontSize: 18,
    bold: false,
    italic: false,
    underline: false,
    align: 'left',
    color: '#111827',
    width: Math.max(...lines.map((l) => l.length)) * 9.5,
    height: lines.length * 21,
    locked: false,
    ...more,
  };
}
export function boardLatex(
  x: number,
  y: number,
  latexSource: string,
  more: Record<string, unknown> = {},
) {
  boardCounter += 1;
  return {
    id: `latex-${boardCounter}`,
    kind: 'latex',
    x,
    y,
    latex: latexSource,
    displayMode: true,
    color: '#111827',
    fontSize: 20,
    width: Math.min(560, 14 + latexSource.length * 7.5),
    height: 44,
    locked: false,
    ...more,
  };
}
export function boardContent(...pages: Record<string, unknown>[][]) {
  return {
    format: 'axya.whiteboard',
    version: 1,
    pages: pages.map((objects, i) => ({
      id: `page-${i + 1}`,
      settings: {
        size: 'a4',
        orientation: 'portrait',
        background: i === 0 ? 'grid' : 'plain',
        color: 'white',
      },
      objects,
    })),
  };
}

export const panel = (
  key: string,
  type: DemoPanel['type'],
  title: string,
  versions: DemoPanelVersion[],
  more: Partial<DemoPanel> = {},
): DemoPanel => ({ key, type, title, versions, ...more });
export const v = (
  by: string,
  day: number,
  content: Record<string, unknown>,
): DemoPanelVersion => ({ by, day, content });

/* ---------- Fusion ---------- */

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  xai: 'xAI',
  openrouter: 'OpenRouter',
};

export interface DraftSpec {
  provider: string;
  model: string;
  text: string;
  status?: StoredDraft['status'];
  note?: string;
}

/**
 * A fused reply as the Fusion service stores it: the final answer, then the `fusion` block recording each draft, its claims, and how the support marks checked out. The marks in `answer` are checked against the drafts' claims with the service's own checkSupport, so a mark that names no claim is shown exactly as the service would show it.
 */
export function fused(
  answer: string,
  drafts: DraftSpec[],
  writer: { provider: string; model: string },
  source: 'own' | 'platform' = 'platform',
): DemoReply {
  let clock = 0;
  const stored: StoredDraft[] = drafts.map((d, i) => {
    const claims = parseClaims(d.text).map((c) => c.text);
    const output = Math.ceil(d.text.length / 3.6);
    const start = 40 + i * 25;
    const end = start + 2_500 + output * 22;
    clock = Math.max(clock, end);
    return {
      label: (['A', 'B', 'C', 'D'] as const)[i],
      provider: d.provider,
      provider_name: PROVIDER_NAMES[d.provider] ?? d.provider,
      model: d.model,
      name: modelName(d.model),
      status: d.status ?? 'complete',
      note: d.note ?? null,
      text: d.text,
      cut: false,
      claims,
      offered: claims.length,
      input_tokens: 2_900 + Math.ceil(d.text.length / 40),
      output_tokens: output,
      start_ms: start,
      end_ms: end,
    };
  });
  const offered = Object.fromEntries(
    stored
      .filter((d) => d.status === 'complete')
      .map((d) => [d.label, d.offered]),
  );
  const check = checkSupport(answer, offered);
  const finalOutput = Math.ceil(answer.length / 3.6);
  const finalStart = clock + 120;
  const finalEnd = finalStart + 3_000 + finalOutput * 20;
  const draftIn = stored.reduce((s, d) => s + d.input_tokens, 0);
  const draftOut = stored.reduce((s, d) => s + d.output_tokens, 0);
  const finalIn =
    3_200 + Math.ceil(stored.reduce((s, d) => s + d.text.length, 0) / 3.6);
  const record: FusionRecord = {
    v: 1,
    source,
    mode: 'fused',
    note: null,
    writer: {
      provider: writer.provider,
      provider_name: PROVIDER_NAMES[writer.provider] ?? writer.provider,
      model: writer.model,
      name: modelName(writer.model),
    },
    drafts: stored,
    support: {
      checked: check.checked,
      dropped: check.dropped,
      unverifiable: check.unverifiable,
      own: check.own,
      marks: check.marks,
    },
    calls: stored.filter((d) => d.status !== 'left_out').length + 1,
    input_tokens: draftIn + finalIn,
    output_tokens: draftOut + finalOutput,
    final_start_ms: finalStart,
    final_end_ms: finalEnd,
  };
  const route: Route = {
    source,
    provider: writer.provider,
    model: writer.model,
  };
  return {
    text: withFusion(check.text, record),
    route,
    seconds: Math.ceil(finalEnd / 1000),
  };
}
