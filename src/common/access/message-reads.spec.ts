/**
 * Keeps deleted messages out of every read (common/access/trash.ts, LIVE_MESSAGE). A deleted message keeps its row for 30 days so it can be put back, and until then it must be gone everywhere: every Prisma read of messages in src/ (`find…`, `count`, `aggregate`, `groupBy`), and every list or count of them read through a relation (`messages:`, `replies:`), must do one of three things: filter on `deleted_at` itself (LIVE_MESSAGE, or a where on the column), carry a `// deleted: <why>` comment on one of the three lines above it, or be listed below with its reason. A new read that does none of these fails here, naming its file and line, as trash-reads.spec.ts does for chats. Writes by id are not covered: a write to a deleted message (a reply still being stored, a run ending) changes nothing a reader sees.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..', '..');

/** Reads that must see deleted rows, or that never see a row at all, each with why. `match` is a piece of the call's text, or of the three lines above it. */
const ALLOWED: { file: string; match: string; why: string }[] = [
  {
    file: 'notifications/notification-kinds.ts',
    match: 'messages: {',
    why: 'A preference group named messages, not a read.',
  },
];

const MODELS =
  /\.message\.(findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy)\(/g;
const RELATIONS = /\b(messages|replies)\s*:\s*(\{|true)/g;
const FILTERED = /LIVE_MESSAGE|deleted_at/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith('.ts') && !name.endsWith('spec.ts') ? [path] : [];
  });
}

/** The text from `at` to the bracket that closes the first one opened after it. */
function balanced(text: string, at: number): string {
  let depth = 0;
  let started = false;
  for (let i = at; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '{') {
      depth += 1;
      started = true;
    } else if (ch === ')' || ch === '}') {
      depth -= 1;
      if (started && depth === 0) return text.slice(at, i + 1);
    }
  }
  return text.slice(at, at + 400);
}

function unclassified(): string[] {
  const out: string[] = [];
  for (const path of files(SRC)) {
    const file = relative(SRC, path).split('\\').join('/');
    const text = readFileSync(path, 'utf8');
    const check = (index: number, call: string, what: string) => {
      const line = text.slice(0, index).split('\n').length;
      const above = text
        .split('\n')
        .slice(Math.max(0, line - 4), line)
        .join('\n');
      if (FILTERED.test(call)) return;
      if (/\/\/ deleted:/.test(above)) return;
      if (
        ALLOWED.some(
          (entry) =>
            entry.file === file &&
            (call.includes(entry.match) || above.includes(entry.match)),
        )
      )
        return;
      out.push(`${file}:${line} ${what}`);
    };
    for (const match of text.matchAll(MODELS))
      check(
        match.index,
        balanced(text, match.index + match[0].length - 1),
        match[0],
      );
    for (const match of text.matchAll(RELATIONS)) {
      const body =
        match[2] === '{'
          ? balanced(text, match.index + match[0].length - 1)
          : 'true';
      check(match.index, body, `${match[1]}: (a list through a relation)`);
    }
  }
  return out;
}

describe('deleted messages stay out of every read', () => {
  it('finds no read of messages that ignores deletion', () => {
    expect(unclassified()).toEqual([]);
  });

  it('notices a new read that ignores deletion', () => {
    const sample = `const rows = await this.prisma.message.findMany({ where: { chat_id: id } });`;
    const found = [...sample.matchAll(MODELS)].map((m) =>
      FILTERED.test(balanced(sample, m.index + m[0].length - 1)),
    );
    expect(found).toEqual([false]);
    const filtered = `await this.prisma.message.findMany({ where: { chat_id: id, ...LIVE_MESSAGE } });`;
    expect(
      [...filtered.matchAll(MODELS)].map((m) =>
        FILTERED.test(balanced(filtered, m.index + m[0].length - 1)),
      ),
    ).toEqual([true]);
    const counted = `_count: { select: { messages: true } }`;
    expect([...counted.matchAll(RELATIONS)]).toHaveLength(1);
  });

  it('keeps every allowance in use, so a stale reason cannot hide a new call', () => {
    for (const entry of ALLOWED) {
      const text = readFileSync(join(SRC, entry.file), 'utf8');
      expect([entry.file, text.includes(entry.match)]).toEqual([
        entry.file,
        true,
      ]);
    }
  });
});
