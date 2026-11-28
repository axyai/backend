/**
 * A note's content (Tiptap JSON, panel-content.ts) as a shared Yjs document and back, written to match the editor's own binding (@tiptap/y-tiptap) exactly, so the server can seed a note that was never shared and save the shared document as a version without the editor's schema:
 *
 * - The document lives in the XML fragment `default` (Tiptap's Collaboration extension's field).
 * - A node is an XmlElement named by its type, with each attribute that is not null set on it.
 * - A run of text nodes is one XmlText; each text's marks are formatting attributes, `{ [mark]: attrs }` (an empty object for a mark without attributes).
 * - Reading back gives `{ type, attrs?, content? }` and texts `{ type: "text", text, marks? }`, with `attrs` only when there are some.
 */
import * as Y from 'yjs';

export const NOTE_FIELD = 'default';

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function marksOf(node: Json): Record<string, Json> {
  const marks: Record<string, Json> = {};
  if (!Array.isArray(node.marks)) return marks;
  for (const mark of node.marks) {
    if (!isRecord(mark) || typeof mark.type !== 'string') continue;
    marks[mark.type] = isRecord(mark.attrs) ? { ...mark.attrs } : {};
  }
  return marks;
}

function elementOf(node: Json): Y.XmlElement | null {
  if (typeof node.type !== 'string' || node.type === 'text') return null;
  const element = new Y.XmlElement(node.type);
  if (isRecord(node.attrs)) {
    for (const [key, value] of Object.entries(node.attrs)) {
      // The binding stores attribute values as they are, objects included.
      if (value !== null && value !== undefined && key !== 'ychange')
        element.setAttribute(key, value as string);
    }
  }
  const children = childrenOf(Array.isArray(node.content) ? node.content : []);
  if (children.length) element.insert(0, children);
  return element;
}

/** A node's content as Yjs children: elements as they are, consecutive texts as one XmlText. */
function childrenOf(content: unknown[]): (Y.XmlElement | Y.XmlText)[] {
  const out: (Y.XmlElement | Y.XmlText)[] = [];
  let run: Json[] = [];
  const flush = () => {
    if (!run.length) return;
    const text = new Y.XmlText();
    text.applyDelta(
      run.map((entry) => ({
        insert: typeof entry.text === 'string' ? entry.text : '',
        attributes: marksOf(entry),
      })),
    );
    out.push(text);
    run = [];
  };
  for (const child of content) {
    if (!isRecord(child)) continue;
    if (child.type === 'text') {
      if (typeof child.text === 'string' && child.text.length) run.push(child);
      continue;
    }
    flush();
    const element = elementOf(child);
    if (element) out.push(element);
  }
  flush();
  return out;
}

/** Writes a Tiptap document into an empty fragment. */
export function writeNote(fragment: Y.XmlFragment, doc: unknown): void {
  const content =
    isRecord(doc) && Array.isArray(doc.content) ? doc.content : [];
  const children = childrenOf(content);
  if (children.length) fragment.insert(0, children);
}

function readItem(item: Y.XmlElement | Y.XmlText | Y.XmlHook): Json | Json[] {
  if (item instanceof Y.XmlText) {
    return (item.toDelta() as { insert: unknown; attributes?: Json }[])
      .filter((delta) => typeof delta.insert === 'string')
      .map((delta) => {
        const text: Json = { type: 'text', text: delta.insert };
        if (delta.attributes && Object.keys(delta.attributes).length) {
          text.marks = Object.entries(delta.attributes).map(([type, attrs]) => {
            const mark: Json = {
              type: type.replace(/--[a-zA-Z0-9+/=]{8}$/, ''),
            };
            if (isRecord(attrs) && Object.keys(attrs).length)
              mark.attrs = attrs;
            return mark;
          });
        }
        return text;
      });
  }
  if (item instanceof Y.XmlElement) {
    const node: Json = { type: item.nodeName };
    const attrs = item.getAttributes();
    if (Object.keys(attrs).length) node.attrs = attrs;
    const children = item.toArray();
    if (children.length)
      node.content = children.flatMap((child) => readItem(child));
    return node;
  }
  return [];
}

/** The fragment as a Tiptap document. */
export function readNote(fragment: Y.XmlFragment): Json {
  return {
    type: 'doc',
    content: fragment.toArray().flatMap((item) => readItem(item)),
  };
}

/** The document's note as panel content. */
export function noteContentOf(doc: Y.Doc): Json {
  return {
    format: 'axya.note',
    version: 1,
    doc: readNote(doc.getXmlFragment(NOTE_FIELD)),
  };
}

/** Replaces the whole note with `doc` in one transaction: what a restore, or a note changed while it was not shared, does to the shared document. */
export function replaceNote(
  target: Y.Doc,
  doc: unknown,
  origin: unknown,
): void {
  target.transact(() => {
    const fragment = target.getXmlFragment(NOTE_FIELD);
    if (fragment.length) fragment.delete(0, fragment.length);
    writeNote(fragment, doc);
  }, origin);
}

/** A note's Tiptap document from panel content, or an empty one. */
export function noteDocOf(content: unknown): unknown {
  return isRecord(content) && isRecord(content.doc)
    ? content.doc
    : { type: 'doc', content: [{ type: 'paragraph' }] };
}

/** Stable JSON for comparing two notes. */
export function sameNote(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== null && value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
