/**
 * Keeps the trash out of every read (common/access/trash.ts). Every Prisma call on chats, projects, panels, PDFs, or recordings in src/, and every list of them read through a relation (`chats:`, `pdfs:`, `panels:`, `recordings:`), must do one of three things: filter on the trash itself (a LIVE_ fragment, or a where on `deleted_at` or `is_active`), carry a `// trash: <why>` comment on one of the three lines above it, or be listed below with its reason. A new call that does none of these fails here, naming its file and line, so a forgotten filter is caught before it ships rather than found by a person who sees a deleted chat come back.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..', '..');

/** Calls reached only after an access check (which refuses the trash), or that must see trashed rows, each with why. `match` is a piece of the call's text, or of the three lines above it. */
const ALLOWED: { file: string; match: string; why: string }[] = [
  // The access checks and the trash itself.
  {
    file: 'trash/trash.service.ts',
    match: '',
    why: 'The trash routes read and write trashed rows on purpose.',
  },
  {
    file: 'trash/storage-cleanup.service.ts',
    match: '',
    why: 'Collects what rows being deleted for good point at, trashed or not, and checks whether any row, trashed or not, still points at a key.',
  },
  {
    file: 'trash/stars.service.ts',
    match: '',
    why: 'Reads stars through LIVE_ relation filters and the access checks.',
  },
  // Writes and reads after an access check on the same chat or project.
  {
    file: 'messages/messages.service.ts',
    match: 'this.prisma.chat.update',
    why: "Counts a message on its chat, after the route's assertChatAccess.",
  },
  {
    file: 'chat-participants/chat-participants.service.ts',
    match: 'this.prisma.chat.update',
    why: 'Marks activity after assertChatAccess.',
  },
  {
    file: 'ai/ai-chat.service.ts',
    match: 'this.prisma.chat.update',
    why: "Counts tokens on a chat after the stream route's assertChatAccess.",
  },
  {
    file: 'ai/panel-context.ts',
    match: 'prisma.panel.findUnique',
    why: 'Skips a panel whose is_active is false (kept equal to deleted_at IS NULL).',
  },
  {
    file: 'yjs/yjs.gateway.ts',
    match: 'this.prisma.panel.findUnique',
    why: 'Refuses a note whose is_active is false.',
  },
  {
    file: 'yjs/live-docs.service.ts',
    match: 'this.prisma.panel.findUnique',
    why: 'Reads who changed a note last, for a note already joined through the gateway.',
  },
  {
    file: 'yjs/collaboration.ts',
    match: 'prisma.chat.findUnique',
    why: "Reads the chat's owner for the plan check, after the caller's access check.",
  },
  {
    file: 'modules/collaboration/collaboration-invite.service.ts',
    match: '.findUnique',
    why: "Reads a title for an invitation's mail after the inviter's access check.",
  },
  {
    file: 'modules/pdf/pdf-reading.service.ts',
    match: '',
    why: "Reads and stores a paper's text; reading a paper that is in the trash is harmless and lets a restore find it read.",
  },
  {
    file: 'modules/library/library.service.ts',
    match: 'this.prisma.project.findUnique',
    why: "Reads a project's title after openLibrary's assertProjectAccess.",
  },
  {
    file: 'modules/library/library.service.ts',
    match: 'this.prisma.pDF.findUnique',
    why: 'Reads a paper after assertPdfAccess.',
  },
  {
    file: 'admin/admin.service.ts',
    match: 'aggregate',
    why: 'Storage counts every stored paper: a trashed one is still in the bucket.',
  },
  {
    file: 'admin/admin-actions.service.ts',
    match: 'count',
    why: 'Deleting an account takes every project and chat it owns, trashed ones too.',
  },
  {
    file: 'users/users.service.ts',
    match: 'deleteMany',
    why: 'Deleting an account deletes every project and chat it owns, trashed or not.',
  },
];

const MODELS =
  /\.(chat|project|panel|pDF|recording)\.(findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy|update|updateMany|upsert|delete|deleteMany)\(/g;
const RELATIONS = /\b(chats|pdfs|panels|recordings)\s*:\s*(\{|true)/g;
const FILTERED = /LIVE_[A-Z_]+|deleted_at|is_active/;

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
      if (/\/\/ trash:/.test(above)) return;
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
      // A list read through a relation: only its own braces count, and `true` reads every row.
      const body =
        match[2] === '{'
          ? balanced(text, match.index + match[0].length - 1)
          : 'true';
      check(match.index, body, `${match[1]}: (a list through a relation)`);
    }
  }
  return out;
}

describe('the trash stays out of every read', () => {
  it('finds no read of chats, projects, panels, PDFs, or recordings that ignores the trash', () => {
    expect(unclassified()).toEqual([]);
  });

  it('notices a new read that ignores the trash', () => {
    const sample = `const rows = await this.prisma.chat.findMany({ where: { created_by: id } });`;
    const found = [...sample.matchAll(MODELS)].map((m) =>
      FILTERED.test(balanced(sample, m.index + m[0].length - 1)),
    );
    expect(found).toEqual([false]);
    const filtered = `await this.prisma.chat.findMany({ where: { ...LIVE_CHAT, created_by: id } });`;
    expect(
      [...filtered.matchAll(MODELS)].map((m) =>
        FILTERED.test(balanced(filtered, m.index + m[0].length - 1)),
      ),
    ).toEqual([true]);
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
