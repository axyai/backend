import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PanelsController } from './panels.controller';
import { PanelsService } from './panels.service';
import { CreatePanelDto } from './dto/create-panel.dto';
import { UpdatePanelContentDto } from './dto/update-panel-content.dto';
import { UpdatePanelDto } from './dto/update-panel.dto';
import { VersionDiffQuery } from './dto/panel-queries';
import { checkContent, MAX_CONTENT_BYTES, panelText } from './panel-content';
import { saveTarget, versionsToPrune, VERSION_PAUSE_MS } from './version-rule';
import type { StorageService } from '../modules/storage/storage.service';
import {
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

const note = (text: string) => ({
  format: 'axya.note',
  version: 1,
  doc: {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  },
});

describe('panels', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let controller: PanelsController;
  let service: PanelsService;
  let storage: { generatePresignedViewUrl: jest.Mock };

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    service = new PanelsService(w.prisma);
    storage = {
      generatePresignedViewUrl: jest.fn().mockResolvedValue('https://signed'),
    };
    controller = new PanelsController(
      service,
      w.prisma,
      storage as unknown as StorageService,
    );
  });

  it('creates a panel only in a chat the caller can write in, as the caller', async () => {
    const dto = await pipeBody(CreatePanelDto, {
      chat_id: ids.otherChat,
      type: 'code',
      title: 'Code',
      created_by: ids.stranger,
      last_modified_by: ids.stranger,
    });
    expect(dto).not.toHaveProperty('created_by');
    expect(dto).not.toHaveProperty('last_modified_by');
    await expect(
      controller.create(ids.participant, dto),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.create(ids.viewer, { ...dto, chat_id: ids.chat }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(
      await pipeErrors(CreatePanelDto, {
        chat_id: ids.chat,
        type: 'spreadsheet',
        title: 'x',
      }),
    ).toContain('The panel type must be note, graph, whiteboard, or code.');
  });

  it('makes a graph or whiteboard only on a plan with tools, and notes and code on every plan', async () => {
    const assertEntitled = jest.fn((_user: string, entitlement: string) =>
      Promise.reject(
        Object.assign(new Error('not on your plan'), { entitlement }),
      ),
    );
    controller.plans = { assertEntitled } as unknown as typeof controller.plans;
    await expect(
      controller.create(ids.owner, {
        chat_id: ids.chat,
        type: 'graph',
        title: 'Orbits',
      }),
    ).rejects.toThrow('not on your plan');
    expect(assertEntitled).toHaveBeenCalledWith(
      ids.owner,
      'tools',
      expect.any(Object),
    );
    assertEntitled.mockClear();
    mocks.panel.count.mockResolvedValue(0);
    await controller
      .create(ids.owner, { chat_id: ids.chat, type: 'note', title: 'Notes' })
      .catch(() => undefined);
    expect(assertEntitled).not.toHaveBeenCalled();
  });

  it('refuses a title of only spaces and trims the rest', async () => {
    expect(await pipeErrors(UpdatePanelDto, { title: '   ' })).toContain(
      'Give the panel a title.',
    );
    expect(await pipeBody(UpdatePanelDto, { title: '  Notes  ' })).toEqual({
      title: 'Notes',
    });
  });

  it('takes who changed the content from the token, and keeps only content, checkpoint, and base', async () => {
    const dto = await pipeBody(UpdatePanelContentDto, {
      content: { code: 'print(1)' },
      checkpoint: true,
      modified_by: ids.stranger,
    });
    expect(dto).toEqual({ content: { code: 'print(1)' }, checkpoint: true });
  });

  it('never lets a panel update move it to another chat', async () => {
    const dto = await pipeBody(UpdatePanelDto, {
      title: 'Renamed',
      chat_id: ids.otherChat,
    });
    expect(dto).toEqual({ title: 'Renamed' });
    await controller.update(ids.participant, ids.panel, dto);
    expect(
      firstArg<{ data: Record<string, unknown> }>(mocks.panel.update).data,
    ).toEqual({ title: 'Renamed' });
  });

  it('hides a panel from someone outside its chat, and a deleted panel from everyone', async () => {
    await expect(
      controller.findOne(ids.stranger, ids.panel),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.getVersionHistory(ids.stranger, ids.panel, {}),
    ).rejects.toBeInstanceOf(NotFoundException);
    mocks.panel.findUnique.mockResolvedValue({
      id: ids.panel,
      chat_id: ids.chat,
      created_by: ids.owner,
      type: 'note',
      is_active: false,
    });
    await expect(
      controller.updateContent(ids.owner, ids.panel, { content: note('x') }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.restoreVersion(ids.owner, ids.panel, ids.missing),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets a viewer read but not save', async () => {
    await expect(
      controller.updateContent(ids.viewer, ids.panel, { content: note('x') }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses to compare with a version that belongs to another panel', async () => {
    mocks.panelVersion.findUnique.mockImplementation(
      (args: { where: { id: string } }) =>
        Promise.resolve(
          args.where.id === 'v-mine'
            ? {
                id: 'v-mine',
                panel_id: ids.panel,
                version_number: 2,
                is_diff: false,
                content: '{}',
              }
            : {
                id: 'v-theirs',
                panel_id: 'another-panel',
                version_number: 1,
                is_diff: false,
                content: '{"secret":1}',
              },
        ),
    );
    await expect(
      controller.getVersionDiff(ids.participant, ids.panel, 'v-mine', {
        compareWith: 'v-theirs',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(
      await pipeErrors(VersionDiffQuery, { compareWith: 'latest' }, 'query'),
    ).toContain('compareWith must be a version id, or current.');
    expect(
      await pipeErrors(VersionDiffQuery, { compareWith: 'current' }, 'query'),
    ).toEqual([]);
  });

  it('lets only the creator or the chat owner delete a panel for good', async () => {
    mocks.panel.deleteMany.mockResolvedValue({ count: 1 });
    await expect(
      controller.permanentlyDelete(ids.participant, ids.panel),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.panel.deleteMany).not.toHaveBeenCalled();
    await controller.permanentlyDelete(ids.owner, ids.panel);
    expect(mocks.panel.deleteMany).toHaveBeenCalledWith({
      where: { id: ids.panel },
    });
  });

  it('moves a panel to the trash for anyone who may write in the chat, keeping its rows', async () => {
    const moved = await controller.remove(ids.participant, ids.panel);
    expect(moved).toMatchObject({ id: ids.panel, deleted: true, trashed: true });
    expect(
      firstArg<{ data: Record<string, unknown> }>(mocks.panel.update).data,
    ).toMatchObject({ is_active: false, deleted_by: ids.participant });
    expect(mocks.panel.deleteMany).not.toHaveBeenCalled();
  });

  it('signs only pictures uploaded to the panel’s own chat', async () => {
    await expect(
      controller.imageUrl(ids.participant, ids.panel, {
        key: `prod/images/usr_x/chat_${ids.otherChat}/1_a.png`,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.imageUrl(ids.participant, ids.panel, {
        key: `prod/pdfs/usr_x/chat_${ids.chat}/1_a.pdf`,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    const answer = await controller.imageUrl(ids.participant, ids.panel, {
      key: `prod/images/usr_x/project_p/chat_${ids.chat}/1_a.png`,
    });
    expect(answer.url).toBe('https://signed');
  });
});

describe('panel content', () => {
  it('accepts each kind in its own format and refuses the rest with a sentence', () => {
    expect(() => checkContent('note', note('hi'))).not.toThrow();
    expect(() =>
      checkContent('code', {
        format: 'axya.code',
        version: 1,
        language: 'python',
        source: 'print(1)',
      }),
    ).not.toThrow();
    expect(() => checkContent('note', { code: 'x' })).toThrow(
      BadRequestException,
    );
    expect(() =>
      checkContent('graph', {
        format: 'axya.graph',
        version: 1,
        view: { xmin: 1, xmax: -1, ymin: 0, ymax: 1 },
        items: [],
      }),
    ).toThrow('A graph needs its view');
    expect(() => checkContent('note', { ...note('x'), version: 9 })).toThrow(
      'reload the page',
    );
  });

  it('refuses content over 2 MB and content nested too deeply', () => {
    expect(() =>
      checkContent('code', {
        format: 'axya.code',
        version: 1,
        language: 'python',
        source: 'a'.repeat(MAX_CONTENT_BYTES),
      }),
    ).toThrow('larger than 2 MB');
    let deep: Record<string, unknown> = {};
    const root = { ...note('x'), deep };
    for (let i = 0; i < 80; i += 1) {
      const next = {};
      deep.child = next;
      deep = next;
    }
    expect(() => checkContent('note', root)).toThrow('nested too deeply');
  });

  it('reads a note as Markdown with its formulas, and a graph as its lines', () => {
    const doc = {
      format: 'axya.note',
      version: 1,
      doc: {
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Hilbert' }],
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'The ring ' },
              { type: 'inlineMath', attrs: { latex: 'k[V]^G' } },
              { type: 'text', text: ' is finitely generated.' },
            ],
          },
          { type: 'blockMath', attrs: { latex: '\\sum a_i' } },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'one' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    expect(panelText('note', doc)).toBe(
      '## Hilbert\n\nThe ring $k[V]^G$ is finitely generated.\n\n$$\\sum a_i$$\n\n- one',
    );
    expect(
      panelText('graph', {
        format: 'axya.graph',
        version: 1,
        view: { xmin: -1, xmax: 1, ymin: -2, ymax: 2 },
        items: [
          { id: 'a', text: 'a = 2', min: 0, max: 5 },
          { id: 'b', text: 'y = sin(a x)', hidden: true },
        ],
      }),
    ).toBe(
      'View: x from -1 to 1, y from -2 to 2\na = 2 (slider from 0 to 5)\ny = sin(a x) (hidden)',
    );
  });
});

describe('the version rule', () => {
  const now = new Date('2026-11-11T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  it('rewrites the open version for its author within the pause', () => {
    expect(
      saveTarget(
        { created_by: 'a', created_at: ago(60_000), is_current: true },
        'a',
        now,
      ),
    ).toBe('in-place');
  });
  it('starts a new version after a pause, for someone else, after a seal, and for the first save', () => {
    expect(
      saveTarget(
        {
          created_by: 'a',
          created_at: ago(VERSION_PAUSE_MS),
          is_current: true,
        },
        'a',
        now,
      ),
    ).toBe('new');
    expect(
      saveTarget(
        { created_by: 'a', created_at: ago(1_000), is_current: true },
        'b',
        now,
      ),
    ).toBe('new');
    expect(
      saveTarget(
        { created_by: 'a', created_at: ago(1_000), is_current: false },
        'a',
        now,
      ),
    ).toBe('new');
    expect(saveTarget(null, 'a', now)).toBe('new');
  });
  it('prunes the oldest versions past the limit, never a pinned one or the newest', () => {
    const versions = Array.from({ length: 6 }, (_, n) => ({
      id: `v${n + 1}`,
      version_number: n + 1,
    }));
    expect(versionsToPrune(versions, new Set(), 4)).toEqual(['v1', 'v2']);
    expect(versionsToPrune(versions, new Set(['v1']), 4)).toEqual(['v2', 'v3']);
    expect(versionsToPrune(versions, new Set(), 10)).toEqual([]);
  });
});

describe('saving content', () => {
  const panel = { id: 'p1', type: 'note' };
  function harness(newest: Record<string, unknown> | null) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      panelVersion: {
        findFirst: jest.fn().mockResolvedValue(newest),
        update: jest.fn((args: { data: Record<string, unknown> }) =>
          Promise.resolve({
            id: 'v-open',
            version_number: 3,
            created_at: args.data.created_at,
          }),
        ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn((args: { data: Record<string, unknown> }) =>
          Promise.resolve({
            id: 'v-new',
            version_number: args.data.version_number,
            created_at: args.data.created_at,
          }),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      panel: { update: jest.fn().mockResolvedValue({}) },
      panelReference: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ full_name: 'Carl Friedrich Gauss' }),
      },
    };
    const prisma = {
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    };
    return {
      tx,
      service: new PanelsService(prisma as unknown as never),
    };
  }

  it('rewrites the open version when its author saves again soon', async () => {
    const { tx, service } = harness({
      id: 'v-open',
      version_number: 3,
      created_at: new Date(Date.now() - 1_000),
      created_by: 'me',
      is_current: true,
      is_diff: false,
      content: JSON.stringify(note('old')),
    });
    const saved = await service.saveContent(panel, 'me', note('new'));
    expect(saved.created).toBe(false);
    expect(saved.version_number).toBe(3);
    expect(tx.panelVersion.create).not.toHaveBeenCalled();
    expect(tx.$queryRaw).toHaveBeenCalled();
  });

  it('starts a new, sealed version for "Save a version"', async () => {
    const { tx, service } = harness({
      id: 'v-old',
      version_number: 3,
      created_at: new Date(Date.now() - VERSION_PAUSE_MS - 1),
      created_by: 'me',
      is_current: true,
      is_diff: false,
      content: JSON.stringify(note('old')),
    });
    const saved = await service.saveContent(panel, 'me', note('new'), {
      checkpoint: true,
    });
    expect(saved.created).toBe(true);
    expect(saved.version_number).toBe(4);
    expect(saved.version_open).toBe(false);
    expect(
      firstArg<{ data: Record<string, unknown> }>(tx.panelVersion.create).data
        .is_current,
    ).toBe(false);
  });

  it('writes nothing for unchanged content', async () => {
    const { tx, service } = harness({
      id: 'v-open',
      version_number: 3,
      created_at: new Date(),
      created_by: 'me',
      is_current: true,
      is_diff: false,
      content: JSON.stringify(note('same')),
    });
    const saved = await service.saveContent(panel, 'me', note('same'));
    expect(saved.unchanged).toBe(true);
    expect(tx.panelVersion.update).not.toHaveBeenCalled();
    expect(tx.panelVersion.create).not.toHaveBeenCalled();
  });

  it('refuses a save over someone else’s newer save, naming them', async () => {
    const { tx, service } = harness({
      id: 'v-theirs',
      version_number: 5,
      created_at: new Date(),
      created_by: 'gauss',
      is_current: true,
      is_diff: false,
      content: JSON.stringify(note('theirs')),
    });
    await expect(
      service.saveContent(panel, 'me', note('mine'), { base: 'v-old:1' }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.saveContent(panel, 'me', note('mine'), { base: 'v-old:1' }),
    ).rejects.toThrow('Carl Friedrich Gauss saved this panel');
    expect(tx.panelVersion.create).not.toHaveBeenCalled();
  });
});
