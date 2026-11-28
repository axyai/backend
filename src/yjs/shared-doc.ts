/**
 * The kinds of panel edited together live, and how each one's content lives in a Yjs document: a note as Tiptap's XML fragment (note-doc.ts), and a code panel as one Y.Text `code` for its source beside a Y.Map `meta` holding its `language`. The page binds the same fields (frontend lib/axya/live/LiveCode.ts for code). Each kind reads panel content into its comparable shape, writes that shape into a document as one change, reads it back, and turns a document into panel content for a saved version.
 */
import * as Y from 'yjs';
import { panelKind } from '../panels/panel-content';
import {
  NOTE_FIELD,
  noteContentOf,
  noteDocOf,
  readNote,
  replaceNote,
  sameNote,
} from './note-doc';

export type SharedKind = 'note' | 'code';

export const CODE_FIELD = 'code';
export const CODE_META = 'meta';

interface DocKind {
  /** Panel content as the shape this kind compares and writes. */
  from(content: unknown): unknown;
  read(doc: Y.Doc): unknown;
  write(doc: Y.Doc, shape: unknown, origin: unknown): void;
  same(a: unknown, b: unknown): boolean;
  /** The document as panel content. */
  content(doc: Y.Doc): Record<string, unknown>;
}

type CodeShape = { language: string; source: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function codeOf(content: unknown): CodeShape {
  return {
    language:
      isRecord(content) && typeof content.language === 'string'
        ? content.language
        : 'plaintext',
    source:
      isRecord(content) && typeof content.source === 'string'
        ? content.source
        : '',
  };
}

function readCode(doc: Y.Doc): CodeShape {
  const language = doc.getMap(CODE_META).get('language');
  return {
    language: typeof language === 'string' ? language : 'plaintext',
    source: doc.getText(CODE_FIELD).toJSON(),
  };
}

const KINDS: Record<SharedKind, DocKind> = {
  note: {
    from: noteDocOf,
    read: (doc) => readNote(doc.getXmlFragment(NOTE_FIELD)),
    write: (doc, shape, origin) => replaceNote(doc, shape, origin),
    same: sameNote,
    content: noteContentOf,
  },
  code: {
    from: codeOf,
    read: readCode,
    write: (doc, shape, origin) => {
      const code = shape as CodeShape;
      doc.transact(() => {
        const text = doc.getText(CODE_FIELD);
        if (text.length) text.delete(0, text.length);
        if (code.source) text.insert(0, code.source);
        doc.getMap(CODE_META).set('language', code.language);
      }, origin);
    },
    same: (a, b) => {
      const x = a as CodeShape;
      const y = b as CodeShape;
      return x.language === y.language && x.source === y.source;
    },
    content: (doc) => ({ format: 'axya.code', version: 1, ...readCode(doc) }),
  },
};

/** The shared kind of a panel's stored type, or null for a kind that is never edited together (graphs and whiteboards save as before). */
export function sharedKindOf(type: string): SharedKind | null {
  const kind = panelKind(type);
  return kind === 'note' || kind === 'code' ? kind : null;
}

/** The kind panel content is written in: code by its format, a note otherwise. */
export function sharedKindOfContent(content: unknown): SharedKind {
  return isRecord(content) && content.format === 'axya.code' ? 'code' : 'note';
}

export const docKind = (kind: SharedKind): DocKind => KINDS[kind];
