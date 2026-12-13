import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  fakePrisma,
  firstArg,
  ids,
  world,
} from '../common/access/fake-prisma.testing-spec';
import {
  assertChatAccess,
  assertHighlightAccess,
  assertPanelAccess,
  assertPdfAccess,
  getChatAccess,
} from '../common/access/chat-access';
import { getProjectAccess } from '../common/access/project-access';
import { canJoinRoom } from '../common/access/room-access';
import {
  LIVE_CHAT,
  LIVE_PDF,
  LIVE_PROJECT,
  TRASH_MS,
  daysLeft,
} from '../common/access/trash';
import {
  openingPassages,
  quoteSources,
  searchPassages,
  searchableChats,
} from '../ai/retrieval-store';
import { itemView, type ItemRow } from '../modules/library/catalogue';
import { TrashService } from './trash.service';
import { TrashPurgeService } from './trash-purge.service';
import {
  MAX_DELETE_ATTEMPTS,
  StorageCleanupService,
  storageKeysIn,
} from './storage-cleanup.service';
import { StarsService } from './stars.service';
import { UsersService } from '../users/users.service';
import { AdminService } from '../admin/admin.service';
import type { TwoFactorService } from '../auth/two-factor.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../modules/storage/storage.service';

const DAY = 24 * 60 * 60 * 1000;

type Transaction = (
  work: (tx: unknown) => Promise<unknown>,
) => Promise<unknown>;

/** The fake database with an interactive transaction: `run` answers for $transaction. */
function withTransaction(
  prisma: PrismaService,
  run: () => Transaction,
): PrismaService {
  return new Proxy(prisma, {
    get: (target, key) =>
      key === '$transaction'
        ? run()
        : (target as unknown as Record<string | symbol, unknown>)[key],
  });
}
const person = (id: string, name: string) => ({
  id,
  username: name.toLowerCase(),
  full_name: name,
  avatar_url: null,
});

describe('a trashed thing is gone from every access path', () => {
  it('answers 404 for a trashed chat to everyone, its owner included', async () => {
    const w = world();
    (w.chats[0] as { deleted_at?: Date }).deleted_at = new Date();
    expect(await getChatAccess(w.prisma, ids.owner, ids.chat)).toBeNull();
    await expect(
      assertChatAccess(w.prisma, ids.owner, ids.chat, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertChatAccess(w.prisma, ids.participant, ids.chat, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The papers, panels, and highlights in it go with it.
    await expect(
      assertPdfAccess(w.prisma, ids.participant, ids.pdf, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertPanelAccess(w.prisma, ids.owner, ids.panel, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The live room refuses to join it.
    expect(await canJoinRoom(w.prisma, ids.owner, `chat:${ids.chat}`)).toBe(
      false,
    );
    expect(await canJoinRoom(w.prisma, ids.owner, `pdf:${ids.pdf}`)).toBe(
      false,
    );
  });

  it('hides a chat whose project is in the trash, and the project itself', async () => {
    const w = world();
    (w.projects[0] as { deleted_at?: Date }).deleted_at = new Date();
    w.mocks.chat.findUnique.mockResolvedValue({
      id: ids.chat,
      created_by: ids.owner,
      project_id: ids.project,
      deleted_at: null,
      participants: [{ id: 'cp' }],
      project: { created_by: ids.owner, deleted_at: new Date(), members: [] },
    });
    expect(await getChatAccess(w.prisma, ids.owner, ids.chat)).toBeNull();
    expect(await getProjectAccess(w.prisma, ids.owner, ids.project)).toBeNull();
    expect(
      await canJoinRoom(w.prisma, ids.viewer, `project:${ids.project}`),
    ).toBe(false);
  });

  it('answers 404 for a trashed paper, its highlights, and a trashed panel, while their chat stays open', async () => {
    const w = world();
    w.mocks.pDF.findUnique.mockResolvedValue({
      id: ids.pdf,
      chat_id: ids.chat,
      uploaded_by: ids.participant,
      s3_key: 'k',
      is_active: false,
      deleted_at: new Date(),
    });
    w.mocks.pDFHighlight.findUnique.mockResolvedValue({
      id: ids.highlight,
      created_by: ids.participant,
      pdf_id: ids.pdf,
      pdf: { chat_id: ids.chat, is_active: false, deleted_at: new Date() },
    });
    w.mocks.panel.findUnique.mockResolvedValue({
      id: ids.panel,
      chat_id: ids.chat,
      created_by: ids.owner,
      type: 'note',
      is_active: false,
      deleted_at: new Date(),
    });
    await expect(
      assertPdfAccess(w.prisma, ids.participant, ids.pdf, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertHighlightAccess(w.prisma, ids.participant, ids.highlight, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertPanelAccess(w.prisma, ids.owner, ids.panel, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await canJoinRoom(w.prisma, ids.owner, `pdf:${ids.pdf}`)).toBe(
      false,
    );
    await expect(
      assertChatAccess(w.prisma, ids.owner, ids.chat, 'read'),
    ).resolves.toBeTruthy();
  });

  it("keeps a trashed paper's passages away from the assistant", async () => {
    const queries: string[] = [];
    const db = {
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        queries.push(strings.join('?'));
        return Promise.resolve([]);
      }),
      chat: { findUnique: jest.fn().mockResolvedValue(null) },
      pDF: { findMany: jest.fn().mockResolvedValue([]) },
      pdfPage: { findUnique: jest.fn() },
    } as unknown as PrismaService;
    await searchPassages(db, [ids.chat], 'spectral gap');
    await openingPassages(db, ids.chat);
    for (const sql of queries) {
      expect(sql).toContain('p.is_active');
      expect(sql).toContain('p.deleted_at IS NULL');
    }
    await quoteSources(
      db,
      [ids.chat],
      [{ pdf_id: ids.pdf, page: 1, text: 'x' }],
    );
    expect(
      firstArg<{ where: Record<string, unknown> }>(
        (db as unknown as { pDF: { findMany: jest.Mock } }).pDF.findMany,
      ).where,
    ).toMatchObject(LIVE_PDF);
    await searchableChats(db, ids.owner, ids.chat);
    const chatArgs = firstArg<{
      select: { project: { select: { chats: { where: unknown } } } };
    }>((db as unknown as { chat: { findUnique: jest.Mock } }).chat.findUnique);
    expect(chatArgs.select.project.select.chats.where).toEqual(LIVE_CHAT);
  });

  it("drops a library item's link to a paper in the trash, or in a trashed chat or project", () => {
    const row = (pdf: Partial<NonNullable<ItemRow['pdf']>>) =>
      ({
        id: 'i',
        library_id: 'l',
        cite_key: 'k',
        paper: {
          paper_key: 'doi:x',
          title: 'A paper',
          authors: [],
          details: null,
        } as never,
        added_at: new Date(),
        updated_at: new Date(),
        adder: null,
        note: null,
        read_status: 'unread',
        starred: false,
        pdf: {
          id: ids.pdf,
          chat_id: ids.chat,
          file_name: 'a.pdf',
          is_active: true,
          chat: { title: 'Chat' },
          ...pdf,
        },
        folders: [],
        tags: [],
      }) as ItemRow;
    const view = (pdf: Partial<NonNullable<ItemRow['pdf']>>) =>
      itemView(row(pdf)).pdf;
    expect(view({})).toMatchObject({ id: ids.pdf, chat_id: ids.chat });
    for (const gone of [
      { is_active: false, deleted_at: new Date() },
      { chat: { title: 'Chat', deleted_at: new Date() } },
      { chat: { title: 'Chat', project: { deleted_at: new Date() } } },
    ])
      expect(view(gone)).toBeNull();
  });
});

/** A trash service over jest mocks, with a live sink that records what it was told, in order. */
function trashSetup() {
  const { prisma, mocks } = fakePrisma();
  const told: unknown[] = [];
  const live = {
    chat: jest.fn((chatId: string, event: { type: string }) =>
      told.push(['chat', chatId, event.type]),
    ),
    chatDeleted: jest.fn((chatId: string) => told.push(['deleted', chatId])),
    panel: jest.fn((...args: unknown[]) =>
      told.push(['panel', ...args.slice(0, 3)]),
    ),
    paper: jest.fn((...args: unknown[]) =>
      told.push(['paper', ...args.slice(0, 3)]),
    ),
    recheck: jest.fn((scope: unknown) => told.push(['recheck', scope])),
  };
  const cleanup = {
    collect: jest
      .fn()
      .mockResolvedValue({ keys: ['k1'], panelIds: ['p1'], fileIds: [] }),
    dropOrphanFiles: jest.fn().mockResolvedValue([]),
    remove: jest.fn().mockResolvedValue({ removed: 1, kept: 0, queued: 0 }),
  };
  const docs = { forget: jest.fn().mockResolvedValue(undefined) };
  const service = new TrashService(
    prisma,
    cleanup as unknown as StorageCleanupService,
    live as never,
    docs as never,
  );
  for (const model of ['project', 'chat', 'panel', 'pDF', 'recording'])
    mocks[model].findMany.mockResolvedValue([]);
  return { prisma, mocks, live, told, cleanup, docs, service };
}

describe('moving into the trash and out of it', () => {
  it('moves a chat out of its project into the trash, tells the room it was trashed, then closes it', async () => {
    const w = world();
    w.mocks.chat.updateMany.mockResolvedValue({ count: 1 });
    const told: unknown[] = [];
    const live = {
      chat: (id: string, e: { type: string }) => told.push([e.type, id]),
      chatDeleted: (id: string) => told.push(['chat.deleted', id]),
    };
    const service = new TrashService(w.prisma, undefined, live as never);
    const moved = await service.moveChat(ids.owner, ids.chat);
    expect(moved.purge_at.getTime() - moved.deleted_at.getTime()).toBe(
      TRASH_MS,
    );
    expect(told).toEqual([
      ['chat.trashed', ids.chat],
      ['chat.deleted', ids.chat],
    ]);
  });

  it('shows an item to the person who trashed it and to its owner, and to nobody else', async () => {
    const { mocks, service } = trashSetup();
    const at = new Date(Date.now() - DAY);
    mocks.chat.findMany.mockImplementation(
      (args: {
        where: { OR?: { created_by?: string; deleted_by?: string }[] };
      }) => {
        const who = args.where.OR?.map((c) => c.created_by ?? c.deleted_by);
        // The query itself asks for the reader as owner or as the one who trashed it.
        return Promise.resolve(
          who?.every((id) => id === ids.owner)
            ? [
                {
                  id: ids.chat,
                  title: 'Spectral gaps',
                  created_by: ids.owner,
                  deleted_at: at,
                  deleted_by: ids.owner,
                  trashed_project_id: null,
                  creator: person(ids.owner, 'Emmy Noether'),
                  deleter: person(ids.owner, 'Emmy Noether'),
                  _count: { messages: 4, pdfs: 1, panels: 2 },
                },
              ]
            : [],
        );
      },
    );
    const mine = await service.list(ids.owner);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({
      kind: 'chat',
      days_left: 29,
      can_restore: true,
      can_delete_forever: true,
      place: { kind: 'personal' },
      detail: { messages: 4, papers: 1, panels: 2 },
    });
    expect((await service.list(ids.participant)).items).toEqual([]);
  });

  it('puts a restored chat back into its project when the person may still add to it', async () => {
    const w = world();
    const service = new TrashService(w.prisma);
    w.mocks.chat.findMany.mockResolvedValue([
      {
        id: ids.otherChat,
        title: 'Lemma 3',
        created_by: ids.editor,
        deleted_at: new Date(),
        deleted_by: ids.editor,
        trashed_project_id: ids.project,
        creator: null,
        deleter: null,
        _count: { messages: 0, pdfs: 0, panels: 0, recordings: 0 },
      },
    ]);
    for (const model of ['project', 'panel', 'pDF', 'recording'])
      w.mocks[model].findMany.mockResolvedValue([]);
    w.mocks.chat.updateMany.mockResolvedValue({ count: 1 });
    const back = await service.restore(ids.editor, 'chat', ids.otherChat);
    expect(back).toMatchObject({
      moved: false,
      restored_to: { kind: 'project', id: ids.project },
    });
    expect(
      firstArg<{ data: { project_id: string | null } }>(w.mocks.chat.updateMany)
        .data.project_id,
    ).toBe(ids.project);
  });

  it('brings a chat back as a personal one, and says so, when its project is gone or the person can no longer add to it', async () => {
    for (const [userId, projectId] of [
      [ids.viewer, ids.project],
      [ids.editor, ids.missing],
    ]) {
      const w = world();
      const service = new TrashService(w.prisma);
      w.mocks.chat.findMany.mockResolvedValue([
        {
          id: ids.otherChat,
          title: 'Lemma 3',
          created_by: userId,
          deleted_at: new Date(),
          deleted_by: userId,
          trashed_project_id: projectId,
          creator: null,
          deleter: null,
          _count: { messages: 0, pdfs: 0, panels: 0, recordings: 0 },
        },
      ]);
      for (const model of ['project', 'panel', 'pDF', 'recording'])
        w.mocks[model].findMany.mockResolvedValue([]);
      w.mocks.chat.updateMany.mockResolvedValue({ count: 1 });
      const back = await service.restore(userId, 'chat', ids.otherChat);
      expect(back.moved).toBe(true);
      expect(back.restored_to.kind).toBe('personal');
      expect(back.message).toMatch(/is back as a personal chat/);
      expect(
        firstArg<{ data: { project_id: string | null } }>(
          w.mocks.chat.updateMany,
        ).data.project_id,
      ).toBeNull();
    }
  });

  it('lets someone who trashed a panel restore it but not delete it for good; its creator or the chat owner may', async () => {
    const w = world();
    const cleanup = {
      collect: jest
        .fn()
        .mockResolvedValue({ keys: [], panelIds: [], fileIds: [] }),
      dropOrphanFiles: jest.fn().mockResolvedValue([]),
      remove: jest.fn().mockResolvedValue({ removed: 0, kept: 0, queued: 0 }),
    };
    const service = new TrashService(w.prisma, cleanup as never);
    const trashedPanel = {
      id: ids.panel,
      title: 'Proof sketch',
      type: 'note',
      chat_id: ids.chat,
      created_by: ids.owner,
      deleted_at: new Date(),
      deleted_by: ids.editor,
      last_modified_at: new Date(),
      creator: null,
      deleter: null,
      chat: { title: 'Spectral gaps', created_by: ids.owner },
    };
    for (const model of ['project', 'chat', 'pDF', 'recording'])
      w.mocks[model].findMany.mockResolvedValue([]);
    w.mocks.panel.findMany.mockResolvedValue([trashedPanel]);
    w.mocks.panel.count.mockResolvedValue(0);
    w.mocks.panel.deleteMany.mockResolvedValue({ count: 1 });
    w.mocks.panel.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      service.deleteForever(ids.editor, 'panel', ids.panel),
    ).rejects.toThrow(/You can restore it/);
    expect(w.mocks.panel.deleteMany).not.toHaveBeenCalled();
    // A stranger does not see it at all.
    await expect(
      service.restore(ids.stranger, 'panel', ids.panel),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.restore(ids.editor, 'panel', ids.panel),
    ).resolves.toMatchObject({
      kind: 'panel',
      restored_to: { kind: 'chat', id: ids.chat },
    });
    await service.deleteForever(ids.owner, 'panel', ids.panel);
    expect(w.mocks.panel.deleteMany).toHaveBeenCalledWith({
      where: { id: ids.panel },
    });
  });

  it('deletes for good only what is past its time when the trash is read, and leaves the rest', async () => {
    const { mocks, service, cleanup } = trashSetup();
    const old = new Date(Date.now() - 31 * DAY);
    const recent = new Date(Date.now() - 2 * DAY);
    const row = (id: string, deleted_at: Date) => ({
      id,
      title: id,
      created_by: ids.owner,
      deleted_at,
      deleted_by: ids.owner,
      creator: null,
      deleter: null,
      _count: { chats: 0, members: 0 },
    });
    mocks.project.findMany.mockResolvedValue([
      row('old', old),
      row('new', recent),
    ]);
    mocks.project.deleteMany.mockResolvedValue({ count: 1 });
    const { items } = await service.list(ids.owner);
    expect(items.map((item) => item.id)).toEqual(['new']);
    expect(mocks.project.deleteMany).toHaveBeenCalledWith({
      where: { id: 'old' },
    });
    expect(cleanup.remove).toHaveBeenCalledTimes(1);
    expect(daysLeft(recent)).toBe(28);
  });

  it('deletes the rows first and the stored objects after, and never twice', async () => {
    const { mocks, service, cleanup, docs } = trashSetup();
    const order: string[] = [];
    cleanup.collect.mockImplementation(() => {
      order.push('collect');
      return Promise.resolve({
        keys: ['a.pdf'],
        panelIds: ['p1'],
        fileIds: [],
      });
    });
    mocks.chat.deleteMany.mockImplementation(() => {
      order.push('rows');
      return Promise.resolve({
        count: order.filter((s) => s === 'rows').length === 1 ? 1 : 0,
      });
    });
    cleanup.remove.mockImplementation(() => {
      order.push('objects');
      return Promise.resolve({ removed: 1, kept: 0, queued: 0 });
    });
    await service.erase('chat', ids.chat, 'chat');
    // A second copy erasing the same chat right after finds nothing to do.
    expect(await service.erase('chat', ids.chat, 'purge')).toBeNull();
    expect(order).toEqual(['collect', 'rows', 'objects', 'collect', 'rows']);
    expect(docs.forget).toHaveBeenCalledWith('p1');
  });
});

describe('the purge', () => {
  /** Two copies of the backend over one database: the advisory lock is granted to whichever asks first while the other holds it. */
  function copies() {
    let held = false;
    const erased: string[] = [];
    const make = () => {
      const { prisma, mocks } = fakePrisma();
      const tx = {
        $queryRaw: () => {
          const got = !held;
          held = true;
          return Promise.resolve([{ locked: got }]);
        },
      };
      const db = withTransaction(prisma, () => (work) => work(tx));
      const trash = {
        stampUnstamped: jest.fn().mockResolvedValue(0),
        due: jest.fn().mockResolvedValue({
          projects: [{ id: 'p-old' }],
          chats: [{ id: 'c-old' }],
          panels: [],
          papers: [],
          recordings: [],
        }),
        erase: jest.fn((kind: string, id: string) => {
          erased.push(`${kind}:${id}`);
          return new Promise((resolve) =>
            setTimeout(() => resolve({ removed: 1, kept: 0, queued: 0 }), 5),
          );
        }),
      };
      const cleanup = {
        retryDue: jest
          .fn()
          .mockResolvedValue({ removed: 0, kept: 0, queued: 0 }),
        sweepIssuedUploads: jest
          .fn()
          .mockResolvedValue({ removed: 2, kept: 1, queued: 0, looked: 3 }),
      };
      return {
        mocks,
        trash,
        purge: new TrashPurgeService(db, trash as never, cleanup as never),
      };
    };
    return { make, erased, release: () => (held = false) };
  }

  it('runs on one copy at a time: the other skips its turn', async () => {
    const { make, erased } = copies();
    const one = make();
    const two = make();
    const [a, b] = await Promise.all([
      one.purge.runOnce(),
      two.purge.runOnce(),
    ]);
    expect([a.ran, b.ran].sort()).toEqual([false, true]);
    expect(erased).toEqual(['project:p-old', 'chat:c-old']);
    expect(a.deleted.project + b.deleted.project).toBe(1);
  });

  it('deletes for good the messages deleted more than 30 days ago, under the same lock', async () => {
    const { make, release } = copies();
    release();
    const copy = make();
    copy.mocks.message.findMany.mockResolvedValue([{ id: 'm-old' }]);
    copy.mocks.message.deleteMany.mockResolvedValue({ count: 1 });
    const before = Date.now();
    const report = await copy.purge.runOnce();
    expect(report.messages).toBe(1);
    const where = firstArg<{
      where: { id: { in: string[] }; deleted_at: { lt: Date } };
    }>(copy.mocks.message.deleteMany).where;
    expect(where.id.in).toEqual(['m-old']);
    expect(before - where.deleted_at.lt.getTime()).toBeGreaterThanOrEqual(
      30 * 86_400_000 - 1_000,
    );
    // A copy that did not get the lock deletes nothing.
    const other = make();
    await other.purge.runOnce();
    expect(other.mocks.message.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes files uploaded and never added, under the lock', async () => {
    const { make, release } = copies();
    release();
    const report = await make().purge.runOnce();
    expect(report.uploads).toBe(3);
    // Two erased items and two abandoned uploads.
    expect(report.objects).toEqual({ removed: 4, kept: 1, queued: 0 });
    const other = make();
    expect((await other.purge.runOnce()).uploads).toBe(0);
  });

  it('erases projects before chats, so nothing inside a project is erased twice', async () => {
    const { make, erased, release } = copies();
    release();
    await make().purge.runOnce();
    expect(erased[0]).toBe('project:p-old');
  });
});

describe('removing stored objects', () => {
  function cleanupSetup(
    remove: jest.Mock = jest.fn().mockResolvedValue(undefined),
  ) {
    const { prisma, mocks } = fakePrisma();
    const storage = {
      configured: true,
      removeObject: remove,
      keyOfUrl: () => null,
      getEnv: () => 'test',
      listKeys: jest.fn().mockResolvedValue([]),
    };
    for (const model of [
      'pDF',
      'file',
      'user',
      'panelVersion',
      'recording',
      'recordingStill',
    ])
      mocks[model].count.mockResolvedValue(0);
    mocks.storageDeletion.deleteMany.mockResolvedValue({ count: 0 });
    const transaction: { run: Transaction } = { run: (work) => work({}) };
    const service = new StorageCleanupService(
      withTransaction(prisma, () => transaction.run),
      storage as unknown as StorageService,
    );
    return { prisma, mocks, storage, service, transaction };
  }

  it('reads the keys a chat owns: its papers with their parsed copies, its recordings with their stills, and the pictures on its whiteboards', async () => {
    const { mocks, service } = cleanupSetup();
    mocks.pDF.findMany.mockResolvedValue([
      { s3_key: 'test/pdfs/usr_a/chat_c/1_a.pdf' },
    ]);
    mocks.panel.findMany.mockResolvedValue([{ id: 'p1' }]);
    mocks.panelVersion.findMany.mockResolvedValue([
      {
        content: JSON.stringify({
          objects: [{ src: 'storage:test/images/usr_a/chat_c/2_b.png' }],
        }),
        panel: { chat_id: 'c' },
      },
    ]);
    mocks.recording.findMany.mockResolvedValue([
      {
        s3_key: 'test/recordings/usr_a/chat_c/3_recording.mp4',
        stills: [
          {
            s3_key:
              'test/recordings/usr_a/chat_c/3_recording.mp4.stills/000008000.jpg',
          },
        ],
      },
    ]);
    mocks.messageFile.findMany.mockResolvedValue([]);
    mocks.projectFile.findMany.mockResolvedValue([]);
    mocks.file.findMany.mockResolvedValue([]);
    const collected = await service.collect({ chatIds: ['c'] });
    expect(collected.keys.sort()).toEqual([
      'test/images/usr_a/chat_c/2_b.png',
      'test/pdfs/usr_a/chat_c/1_a.pdf',
      'test/pdfs/usr_a/chat_c/1_a.pdf.axdoc.json',
      'test/recordings/usr_a/chat_c/3_recording.mp4',
      'test/recordings/usr_a/chat_c/3_recording.mp4.stills/000008000.jpg',
    ]);
    expect(collected.panelIds).toEqual(['p1']);
    expect(storageKeysIn('"storage:../../etc"')).toEqual([]);
  });

  it('takes from a panel only the pictures uploaded to its own chat: a key someone typed into its content is not theirs to delete', async () => {
    const { mocks, storage, service } = cleanupSetup();
    mocks.pDF.findMany.mockResolvedValue([]);
    mocks.recording.findMany.mockResolvedValue([]);
    mocks.panel.findMany.mockResolvedValue([{ id: 'p1' }]);
    mocks.panelVersion.findMany.mockResolvedValue([
      {
        // A whiteboard (or a note: any panel's text) naming another person's stored files beside its own picture.
        content: JSON.stringify({
          objects: [
            { src: 'storage:test/images/usr_a/chat_c/2_b.png' },
            { src: 'storage:test/pdfs/usr_victim/project_p/9_thesis.pdf' },
            { src: 'storage:test/images/usr_victim/chat_other/4_board.png' },
            {
              src: 'storage:prod/recordings/usr_victim/chat_c/5_recording.mp4',
            },
            { src: 'storage:test/images/chat_c/usr_victim/6_x.png' },
          ],
        }),
        panel: { chat_id: 'c' },
      },
    ]);
    mocks.messageFile.findMany.mockResolvedValue([]);
    mocks.projectFile.findMany.mockResolvedValue([]);
    mocks.file.findMany.mockResolvedValue([]);
    const collected = await service.collect({ panelIds: ['p1'] });
    expect(collected.keys).toEqual(['test/images/usr_a/chat_c/2_b.png']);
    // And a file a linked source keeps for a project counts as still pointed at, whoever asks for it to go.
    mocks.sourceFile.count.mockImplementation(
      (args: { where: { s3_key: string } }) =>
        Promise.resolve(
          args.where.s3_key === 'test/pdfs/usr_victim/project_p/9_thesis.pdf'
            ? 1
            : 0,
        ),
    );
    const report = await service.remove(
      ['test/pdfs/usr_victim/project_p/9_thesis.pdf'],
      'panel',
    );
    expect(report).toEqual({ removed: 0, kept: 1, queued: 0 });
    expect(storage.removeObject).not.toHaveBeenCalled();
  });

  it('never deletes an object another row still points at, such as one PDF shared by two chats', async () => {
    const { mocks, storage, service } = cleanupSetup();
    mocks.pDF.count.mockImplementation((args: { where: { s3_key: string } }) =>
      Promise.resolve(args.where.s3_key === 'shared.pdf' ? 1 : 0),
    );
    const report = await service.remove(
      ['shared.pdf', 'shared.pdf.axdoc.json', 'alone.pdf'],
      'paper',
    );
    expect(report).toEqual({ removed: 1, kept: 2, queued: 0 });
    expect(storage.removeObject).toHaveBeenCalledTimes(1);
    expect(storage.removeObject).toHaveBeenCalledWith('alone.pdf');
  });

  it('records what the bucket refused, retries it, and gives up only on the record', async () => {
    const failing = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('Slow down'), { name: 'SlowDown' }),
      );
    const { mocks, service, transaction } = cleanupSetup(failing);
    let attempts = 0;
    mocks.storageDeletion.findUnique.mockImplementation(() =>
      Promise.resolve(attempts ? { attempts } : null),
    );
    mocks.storageDeletion.upsert.mockImplementation(
      (args: { create: { attempts: number } }) => {
        attempts = args.create.attempts;
        return Promise.resolve({});
      },
    );
    const report = await service.remove(['a.pdf'], 'paper');
    expect(report.queued).toBe(1);
    const first = firstArg<{
      create: { attempts: number; last_error: string; gave_up_at: Date | null };
    }>(mocks.storageDeletion.upsert);
    expect(first.create).toMatchObject({ attempts: 1, gave_up_at: null });
    expect(first.create.last_error).toMatch(/SlowDown/);

    // The retry takes due rows under its own lock and keeps failing until the tries run out.
    transaction.run = (work) =>
      work({
        $queryRaw: () => Promise.resolve([{ locked: true }]),
        storageDeletion: {
          findMany: () => Promise.resolve([{ key: 'a.pdf', reason: 'paper' }]),
          updateMany: () => Promise.resolve({ count: 1 }),
        },
      });
    for (let i = 1; i < MAX_DELETE_ATTEMPTS; i += 1) await service.retryDue();
    const last = (
      mocks.storageDeletion.upsert.mock.calls.at(-1) as [
        { update: { attempts: number; gave_up_at: Date | null } },
      ]
    )[0];
    expect(last.update.attempts).toBe(MAX_DELETE_ATTEMPTS);
    expect(last.update.gave_up_at).toBeInstanceOf(Date);

    // Once the bucket answers, the record goes.
    failing.mockResolvedValue(undefined);
    expect((await service.retryDue()).removed).toBe(1);
    expect(mocks.storageDeletion.deleteMany).toHaveBeenLastCalledWith({
      where: { key: 'a.pdf' },
    });
  });

  it('deletes an upload never added a day after its address was issued, keeps one a row points at, and drops both records', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    const { service, mocks } = cleanupSetup(remove);
    service.now = () => new Date(Date.UTC(2026, 10, 12, 12));
    mocks.issuedUpload.findMany.mockResolvedValue([
      { key: 'test/pdfs/usr_a/chat_c/1_never.pdf' },
      { key: 'test/pdfs/usr_a/chat_c/2_added.pdf' },
    ]);
    mocks.issuedUpload.deleteMany.mockResolvedValue({ count: 2 });
    mocks.pDF.count.mockImplementation(
      ({ where }: { where: { s3_key: string } }) =>
        Promise.resolve(where.s3_key.endsWith('2_added.pdf') ? 1 : 0),
    );
    expect(await service.sweepIssuedUploads(500)).toEqual({
      removed: 1,
      kept: 1,
      queued: 0,
      looked: 2,
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('test/pdfs/usr_a/chat_c/1_never.pdf');
    const asked = firstArg<{
      where: { issued_at: { lt: Date } };
      take: number;
    }>(mocks.issuedUpload.findMany);
    expect(asked.where.issued_at.lt).toEqual(
      new Date(Date.UTC(2026, 10, 11, 12)),
    );
    expect(asked.take).toBe(500);
    expect(mocks.issuedUpload.deleteMany).toHaveBeenCalledWith({
      where: {
        key: {
          in: [
            'test/pdfs/usr_a/chat_c/1_never.pdf',
            'test/pdfs/usr_a/chat_c/2_added.pdf',
          ],
        },
      },
    });
  });

  it('looks at nothing when no address is a day old', async () => {
    const { service, mocks } = cleanupSetup();
    mocks.issuedUpload.findMany.mockResolvedValue([]);
    expect(await service.sweepIssuedUploads(500)).toEqual({
      removed: 0,
      kept: 0,
      queued: 0,
      looked: 0,
    });
    expect(mocks.issuedUpload.deleteMany).not.toHaveBeenCalled();
  });

  it('treats an object already gone as removed', async () => {
    const { service, mocks } = cleanupSetup(
      jest.fn().mockResolvedValue(undefined),
    );
    expect(await service.remove(['gone.pdf'], 'paper')).toEqual({
      removed: 1,
      kept: 0,
      queued: 0,
    });
    expect(mocks.storageDeletion.upsert).not.toHaveBeenCalled();
  });
});

describe('stars', () => {
  it("are a person's own: starring needs read access, and unstarring touches only their own star", async () => {
    const w = world();
    const stars = new StarsService(w.prisma);
    await expect(
      stars.star(ids.stranger, 'chat', ids.chat),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      stars.star(ids.viewer, 'project', ids.project),
    ).resolves.toEqual({
      kind: 'project',
      id: ids.project,
      starred: true,
    });
    expect(firstArg<{ data: unknown[] }>(w.mocks.star.createMany).data).toEqual(
      [{ user_id: ids.viewer, project_id: ids.project }],
    );
    await stars.unstar(ids.viewer, 'project', ids.project);
    expect(firstArg<{ where: unknown }>(w.mocks.star.deleteMany).where).toEqual(
      {
        user_id: ids.viewer,
        project_id: ids.project,
      },
    );
  });

  it('leave a starred thing in the trash out of the list, keeping the star for a restore', async () => {
    const w = world();
    w.mocks.star.findMany.mockResolvedValue([]);
    await new StarsService(w.prisma).list(ids.owner);
    const where = firstArg<{ where: { OR: unknown[] } }>(
      w.mocks.star.findMany,
    ).where;
    expect(where.OR).toEqual([{ chat: LIVE_CHAT }, { project: LIVE_PROJECT }]);
    expect(w.mocks.star.deleteMany).not.toHaveBeenCalled();
  });
});

describe('deleting an account removes what it stored', () => {
  it('removes the keys its rows named, everything under its own prefixes, and its picture, after the rows are gone', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      id: ids.viewer,
      subscription_status: 'cancelled',
      avatar_url: 'https://files.example/test/profiles/usr_v/1_me.png',
    });
    // A shared project already in the trash does not stop the deletion: its members lost it already.
    mocks.project.findMany.mockResolvedValue([
      {
        id: 'p1',
        title: 'Old',
        deleted_at: new Date(),
        members: [{ id: 'm' }],
      },
    ]);
    mocks.chat.findMany.mockResolvedValue([{ id: 'c1' }]);
    const order: string[] = [];
    mocks.user.delete.mockImplementation(() => {
      order.push('account');
      return Promise.resolve({});
    });
    const cleanup = {
      collect: jest.fn().mockResolvedValue({
        keys: ['test/pdfs/usr_v/chat_c1/1_a.pdf'],
        panelIds: [],
        fileIds: [],
      }),
      keysOfAccount: jest
        .fn()
        .mockResolvedValue(['test/images/usr_v/chat_x/2_b.png']),
      keyOf: () => `test/profiles/usr_${ids.viewer}/1_me.png`,
      dropOrphanFiles: jest.fn().mockResolvedValue([]),
      remove: jest.fn(() => {
        order.push('objects');
        return Promise.resolve({ removed: 3, kept: 0, queued: 0 });
      }),
    };
    const connections = {
      revokeAll: jest.fn(() => {
        order.push('grants');
        return Promise.resolve({ revoked: 1, failed: 0 });
      }),
    };
    const service = new UsersService(
      prisma,
      {} as TwoFactorService,
      undefined,
      cleanup as never,
      undefined,
      undefined,
      connections as never,
    );
    await service.deleteUser(ids.viewer);
    // Each provider is told to end Axya's access before the account and its tokens go.
    expect(connections.revokeAll).toHaveBeenCalledWith(ids.viewer);
    expect(cleanup.collect).toHaveBeenCalledWith({
      projectIds: ['p1'],
      chatIds: ['c1'],
      uploaderId: ids.viewer,
    });
    expect(mocks.chat.deleteMany).toHaveBeenCalledWith({
      where: { created_by: ids.viewer },
    });
    expect(order).toEqual(['grants', 'account', 'objects']);
    expect(cleanup.remove).toHaveBeenCalledWith(
      [
        'test/pdfs/usr_v/chat_c1/1_a.pdf',
        'test/images/usr_v/chat_x/2_b.png',
        `test/profiles/usr_${ids.viewer}/1_me.png`,
      ],
      'account',
    );
  });

  it('does not delete a stored file the account only named as its picture: a picture address is whatever the person typed', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      id: ids.viewer,
      subscription_status: 'active',
      avatar_url: `test/pdfs/usr_${ids.owner}/project_p/9_thesis.pdf`,
    });
    mocks.project.findMany.mockResolvedValue([]);
    mocks.chat.findMany.mockResolvedValue([]);
    const cleanup = {
      collect: jest
        .fn()
        .mockResolvedValue({ keys: [], panelIds: [], fileIds: [] }),
      keysOfAccount: jest.fn().mockResolvedValue([]),
      keyOf: (url: string) => url,
      dropOrphanFiles: jest.fn().mockResolvedValue([]),
      remove: jest.fn().mockResolvedValue({ removed: 0, kept: 0, queued: 0 }),
    };
    await new UsersService(
      prisma,
      {} as TwoFactorService,
      undefined,
      cleanup as never,
    ).deleteUser(ids.viewer);
    expect(cleanup.remove).toHaveBeenCalledWith([], 'account');
  });

  it('still refuses while a project in use has other members', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      id: ids.viewer,
      subscription_status: 'cancelled',
    });
    mocks.project.findMany.mockResolvedValue([
      { id: 'p1', title: 'Shared', deleted_at: null, members: [{ id: 'm' }] },
    ]);
    const service = new UsersService(prisma, {} as TwoFactorService);
    await expect(service.deleteUser(ids.viewer)).rejects.toThrow(
      /Other people are members/,
    );
    expect(mocks.user.delete).not.toHaveBeenCalled();
  });
});

describe('moving a paper to the trash', () => {
  it("is for its uploader or the chat's owner", async () => {
    const w = world();
    w.mocks.pDF.update.mockResolvedValue({});
    const service = new TrashService(w.prisma);
    // The world's paper was added by the participant, in the owner's chat; an editor of the project may write there but did not add it.
    await expect(service.movePaper(ids.editor, ids.pdf)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.movePaper(ids.participant, ids.pdf),
    ).resolves.toMatchObject({ kind: 'paper', trashed: true });
    expect(
      firstArg<{ data: Record<string, unknown> }>(w.mocks.pDF.update).data,
    ).toMatchObject({
      is_active: false,
      deleted_by: ids.participant,
    });
  });
});

describe('admin counts leave the trash out', () => {
  it('counts chats, projects, and their messages in use, and reports the trash and the cleanup record beside them', async () => {
    const { prisma, mocks } = fakePrisma();
    const db = new Proxy(prisma, {
      get: (target, key) =>
        key === '$queryRaw'
          ? () => Promise.resolve([])
          : (target as unknown as Record<string | symbol, unknown>)[key],
    });
    for (const model of [
      'user',
      'chat',
      'project',
      'message',
      'workspaceInvite',
      'storageDeletion',
    ])
      mocks[model].count.mockResolvedValue(0);
    mocks.user.groupBy.mockResolvedValue([]);
    for (const model of ['file', 'pDF', 'recording'])
      mocks[model].aggregate.mockResolvedValue({
        _count: { _all: 0 },
        _sum: { size: 0, file_size: 0 },
      });
    const admin = new AdminService(
      db,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const overview = await admin.overview();
    const wheres = (
      mocks.chat.count.mock.calls as [{ where?: unknown }?][]
    ).map((call) => call[0]?.where);
    expect(wheres).toContainEqual(LIVE_CHAT);
    expect(wheres).toContainEqual({ deleted_at: { not: null } });
    expect(
      (mocks.project.count.mock.calls as [{ where?: unknown }?][]).map(
        (call) => call[0]?.where,
      ),
    ).toContainEqual(LIVE_PROJECT);
    expect(
      (mocks.message.count.mock.calls as [{ where?: unknown }?][]).map(
        (call) => call[0]?.where,
      ),
    ).toContainEqual({ deleted_at: null, chat: LIVE_CHAT });
    expect(overview.content).toHaveProperty('in_trash');
    expect(overview.storage).toHaveProperty('cleanup');
  });
});
