/**
 * What each kind of panel stores as its content, how a save is checked before it is stored, and how a panel reads as plain text (for the assistant's prompt and for the history's readable diff). Every content is a JSON object that names its format and the version of that format, so a later shape can be migrated from it:
 *
 * - note: `{ format: "axya.note", version: 1, doc }`, where `doc` is the editor's document (Tiptap JSON, `{ type: "doc", content: [...] }`), formulas as `inlineMath` and `blockMath` nodes carrying `attrs.latex`.
 * - graph: `{ format: "axya.graph", version: 1, view: { xmin, xmax, ymin, ymax }, items: [{ id, text, hue?, hidden?, min?, max?, step?, from?, to? }] }`, one line per item as it was typed ("y = sin(a x)", "(cos(t), sin(t))", "a = 2"), a slider's range on a constant, a parametric curve's range of t in `from` and `to`.
 * - whiteboard: `{ format: "axya.whiteboard", version: 1, pages: [{ id, settings: { size, orientation, background, color }, objects: [...] }] }`, the canvas's own objects (pen and marker strokes, shapes and connectors, text, LaTeX, calculations, tables, and images, whose `src` is `storage:<key>` for an uploaded picture).
 * - code: `{ format: "axya.code", version: 1, language, source }`.
 *
 * Older panels made before these formats (types `desmos` and `latex`, or content without a format) are still read; they are shown as a graph and as code.
 */
import { BadRequestException } from '@nestjs/common';

/** The kinds of panel a person can make today. */
export const PANEL_TYPES = ['note', 'graph', 'whiteboard', 'code'] as const;
export type PanelKind = (typeof PANEL_TYPES)[number];

/** The kind an older type is read as. */
export function panelKind(type: string): PanelKind {
  if (type === 'desmos') return 'graph';
  if (type === 'latex') return 'code';
  return (PANEL_TYPES as readonly string[]).includes(type)
    ? (type as PanelKind)
    : 'note';
}

export const PANEL_KIND_NAMES: Record<PanelKind, string> = {
  note: 'Note',
  graph: 'Graph',
  whiteboard: 'Whiteboard',
  code: 'Code',
};

/** The newest version of each format this server writes and reads. */
export const CONTENT_VERSION = 1;

/** The largest content one save may carry, as stored JSON: about 2 MB, room for a long note or a dense whiteboard, never a file (pictures go to storage). */
export const MAX_CONTENT_BYTES = 2_000_000;
/** How deeply a content may nest; a note's lists inside quotes inside lists stay far below it. */
const MAX_DEPTH = 64;

export type PanelContent = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function depthOf(value: unknown, limit: number, depth = 0): number {
  if (depth > limit) return depth;
  if (Array.isArray(value)) {
    let deepest = depth;
    for (const entry of value) {
      deepest = Math.max(deepest, depthOf(entry, limit, depth + 1));
      if (deepest > limit) return deepest;
    }
    return deepest;
  }
  if (isRecord(value)) {
    let deepest = depth;
    for (const entry of Object.values(value)) {
      deepest = Math.max(deepest, depthOf(entry, limit, depth + 1));
      if (deepest > limit) return deepest;
    }
    return deepest;
  }
  return depth;
}

const refuse = (message: string): never => {
  throw new BadRequestException(message);
};

/** A string field, or the fallback when it is missing or not text. */
const str = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback;

const finite = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value);

/** The content as it will be stored, or a 400 with one sentence saying what is wrong with it. Checks the size, the nesting, the format and its version, and the shape each kind needs; anything else inside is the editor's own. */
export function checkContent(type: string, content: unknown): string {
  if (!isRecord(content)) refuse('The panel content must be an object.');
  const body = content as PanelContent;
  const stored = JSON.stringify(body);
  if (Buffer.byteLength(stored, 'utf8') > MAX_CONTENT_BYTES)
    refuse(
      'This panel is larger than 2 MB, so it cannot be saved. Split it into two panels, or remove large pictures.',
    );
  if (depthOf(body, MAX_DEPTH) > MAX_DEPTH)
    refuse('The panel content is nested too deeply to be saved.');
  const kind = panelKind(type);
  if (body.format !== `axya.${kind}`)
    refuse(
      `A ${PANEL_KIND_NAMES[kind].toLowerCase()} panel's content must have the format "axya.${kind}".`,
    );
  if (
    !Number.isInteger(body.version) ||
    (body.version as number) < 1 ||
    (body.version as number) > CONTENT_VERSION
  )
    refuse(
      `This server reads version ${CONTENT_VERSION} of the panel format; reload the page to get the current editor.`,
    );
  if (kind === 'note') {
    if (!isRecord(body.doc) || body.doc.type !== 'doc')
      refuse('A note needs its document.');
  } else if (kind === 'code') {
    if (typeof body.source !== 'string') refuse('Code needs its source text.');
    if (typeof body.language !== 'string' || body.language.length > 40)
      refuse('Code needs the name of its language.');
  } else if (kind === 'graph') {
    const view = body.view;
    if (
      !isRecord(view) ||
      !['xmin', 'xmax', 'ymin', 'ymax'].every((key) => finite(view[key])) ||
      (view.xmin as number) >= (view.xmax as number) ||
      (view.ymin as number) >= (view.ymax as number)
    )
      refuse('A graph needs its view: xmin below xmax and ymin below ymax.');
    if (!Array.isArray(body.items) || body.items.length > 200)
      refuse('A graph holds at most 200 expressions.');
    for (const item of body.items as unknown[]) {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        typeof item.text !== 'string' ||
        item.text.length > 2_000
      )
        refuse(
          'Each expression of a graph needs an id and its text (up to 2,000 characters).',
        );
    }
  } else if (kind === 'whiteboard') {
    if (!Array.isArray(body.pages) || body.pages.length > 50)
      refuse('A whiteboard holds at most 50 pages.');
    for (const page of body.pages as unknown[]) {
      if (
        !isRecord(page) ||
        typeof page.id !== 'string' ||
        !Array.isArray(page.objects) ||
        page.objects.length > 20_000
      )
        refuse(
          'Each page of a whiteboard needs an id and its objects (at most 20,000).',
        );
    }
  }
  return stored;
}

/* ---------- Reading a panel as text ---------- */

type Node = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  content?: Node[];
};

function inlineText(nodes: Node[] | undefined): string {
  return (nodes ?? [])
    .map((node) => {
      if (node.type === 'text') {
        let text = node.text ?? '';
        const marks = node.marks ?? [];
        if (marks.some((mark) => mark.type === 'code')) text = `\`${text}\``;
        if (marks.some((mark) => mark.type === 'bold')) text = `**${text}**`;
        if (marks.some((mark) => mark.type === 'italic')) text = `*${text}*`;
        const link = marks.find((mark) => mark.type === 'link');
        if (link && typeof link.attrs?.href === 'string')
          text = `[${text}](${link.attrs.href})`;
        return text;
      }
      if (node.type === 'inlineMath') return `$${str(node.attrs?.latex)}$`;
      if (node.type === 'hardBreak') return '\n';
      return inlineText(node.content);
    })
    .join('');
}

function blockText(node: Node, indent = ''): string[] {
  const children = node.content ?? [];
  switch (node.type) {
    case 'doc':
      return children.flatMap((child) => [...blockText(child, indent), '']);
    case 'heading':
      return [
        `${indent}${'#'.repeat(Number(node.attrs?.level ?? 1))} ${inlineText(children)}`,
      ];
    case 'paragraph':
      return [`${indent}${inlineText(children)}`];
    case 'blockMath':
      return [`${indent}$$${str(node.attrs?.latex)}$$`];
    case 'codeBlock':
      return [
        `${indent}\`\`\`${str(node.attrs?.language)}`,
        ...inlineText(children)
          .split('\n')
          .map((line) => `${indent}${line}`),
        `${indent}\`\`\``,
      ];
    case 'blockquote':
      return children.flatMap((child) =>
        blockText(child, '').map((line) => `${indent}> ${line}`),
      );
    case 'horizontalRule':
      return [`${indent}---`];
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return children.flatMap((item, index) => {
        const marker =
          node.type === 'orderedList'
            ? `${Number(node.attrs?.start ?? 1) + index}.`
            : node.type === 'taskList'
              ? item.attrs?.checked
                ? '- [x]'
                : '- [ ]'
              : '-';
        const [first, ...rest] = (item.content ?? []).flatMap((child) =>
          blockText(child, ''),
        );
        return [
          `${indent}${marker} ${first ?? ''}`,
          ...rest.map((line) => `${indent}  ${line}`),
        ];
      });
    default:
      return children.length
        ? children.flatMap((child) => blockText(child, indent))
        : node.text
          ? [`${indent}${node.text}`]
          : [];
  }
}

function noteText(content: PanelContent): string {
  const doc = isRecord(content.doc) ? (content.doc as Node) : null;
  if (!doc) return '';
  return blockText(doc)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const num = (value: unknown) =>
  finite(value) ? String(Number((value as number).toPrecision(6))) : '?';

function graphText(content: PanelContent): string {
  const lines: string[] = [];
  const view = isRecord(content.view) ? content.view : null;
  if (view)
    lines.push(
      `View: x from ${num(view.xmin)} to ${num(view.xmax)}, y from ${num(view.ymin)} to ${num(view.ymax)}`,
    );
  for (const item of Array.isArray(content.items) ? content.items : []) {
    if (!isRecord(item) || typeof item.text !== 'string' || !item.text.trim())
      continue;
    const notes: string[] = [];
    if (finite(item.min) && finite(item.max))
      notes.push(`slider from ${num(item.min)} to ${num(item.max)}`);
    if (finite(item.from) && finite(item.to))
      notes.push(`from ${num(item.from)} to ${num(item.to)}`);
    if (item.hidden === true) notes.push('hidden');
    lines.push(
      `${item.text.trim()}${notes.length ? ` (${notes.join(', ')})` : ''}`,
    );
  }
  // Legacy Desmos-style content kept its lines as LaTeX.
  for (const item of Array.isArray(content.expressions)
    ? content.expressions
    : []) {
    if (isRecord(item) && typeof item.latex === 'string')
      lines.push(item.latex);
  }
  return lines.join('\n');
}

function codeText(content: PanelContent): string {
  if (typeof content.source === 'string') return content.source;
  if (typeof content.code === 'string') return content.code;
  return '';
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

function whiteboardText(content: PanelContent): string {
  const pages = Array.isArray(content.pages) ? content.pages : [];
  const lines: string[] = [];
  pages.forEach((page, index) => {
    if (!isRecord(page)) return;
    const settings = isRecord(page.settings) ? page.settings : {};
    const objects = (Array.isArray(page.objects) ? page.objects : []).filter(
      isRecord,
    );
    lines.push(
      `Page ${index + 1} (${str(settings.size, 'a4').toUpperCase()} ${str(settings.orientation, 'portrait')}, ${str(settings.background, 'plain')} paper): ${plural(objects.length, 'object')}`,
    );
    const ink = objects.filter(
      (object) => object.kind === 'pen' || object.kind === 'marker',
    ).length;
    if (ink) lines.push(`- ${plural(ink, 'stroke')} of handwriting`);
    for (const object of objects) {
      const where = `at (${Math.round(Number(object.x ?? (isRecord(object.start) ? object.start.x : 0)) || 0)}, ${Math.round(Number(object.y ?? (isRecord(object.start) ? object.start.y : 0)) || 0)})`;
      const label =
        typeof object.label === 'string' && object.label
          ? `, labelled "${object.label}"`
          : '';
      if (object.kind === 'text')
        lines.push(`- Text ${where}: ${str(object.text)}`);
      else if (object.kind === 'latex')
        lines.push(`- Formula ${where}: $${str(object.latex)}$`);
      else if (object.kind === 'calc')
        lines.push(`- Calculation ${where}: ${str(object.expression)}`);
      else if (object.kind === 'table' && Array.isArray(object.cells))
        lines.push(
          `- Table ${where}:`,
          ...(object.cells as unknown[]).map(
            (row) =>
              `  | ${(Array.isArray(row) ? row : []).map(String).join(' | ')} |`,
          ),
        );
      else if (object.kind === 'shape')
        lines.push(`- ${str(object.shape, 'shape')} ${where}${label}`);
      else if (object.kind === 'image')
        lines.push(`- Picture "${str(object.name, 'image')}" ${where}`);
    }
  });
  return lines.join('\n');
}

/** A panel's content as plain text: a note as Markdown with its formulas in dollars, a graph as its view and lines, code as its source, a whiteboard as what is on each page. */
export function panelText(type: string, content: unknown): string {
  if (!isRecord(content)) return '';
  switch (panelKind(type)) {
    case 'note':
      return noteText(content);
    case 'graph':
      return graphText(content);
    case 'code':
      return codeText(content);
    case 'whiteboard':
      return whiteboardText(content);
  }
}

/** The language a code panel's text is in, for a fence around it. */
export function panelLanguage(type: string, content: unknown): string {
  if (panelKind(type) === 'code' && isRecord(content))
    return typeof content.language === 'string'
      ? content.language
      : type === 'latex'
        ? 'latex'
        : '';
  return panelKind(type) === 'note' ? 'markdown' : '';
}
