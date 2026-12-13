/**
 * The operators' Operations page: a stored object is shown by its folder and never its file or an address, the lists leave the trash out, a scan or a linked source whose holder stopped renewing is told from one being read, and the trash says when its first item of each kind is erased.
 */
import type { PrismaService } from '../prisma/prisma.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import { TRASH_MS } from '../common/access/trash';
import { AdminOperationsService, folderOf } from './admin-operations.service';

const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms);
const MINUTE = 60_000;
const cantorRef: unknown = expect.objectContaining({ id: 'c', plan: 'max' });
const cantor = {
  id: 'c',
  full_name: 'Georg Cantor',
  username: 'cantor',
  email: 'cantor@example.org',
  avatar_url: null,
  subscription_tier: 'max',
};

function setup() {
  const { mocks } = fakePrisma();
  const queryRaw = jest.fn().mockResolvedValue([]);
  const db = new Proxy(
    {},
    {
      get: (_target, key: string) =>
        key === '$queryRaw' ? queryRaw : mocks[key],
    },
  ) as unknown as PrismaService;
  for (const model of ['pDF', 'recording', 'connection', 'linkedSource'])
    for (const method of ['groupBy', 'findMany'])
      mocks[model][method].mockResolvedValue([]);
  mocks.storageDeletion.findMany.mockResolvedValue([]);
  for (const model of ['storageDeletion', 'issuedUpload', 'pDF'])
    mocks[model].count.mockResolvedValue(0);
  for (const model of [
    'chat',
    'project',
    'panel',
    'pDF',
    'recording',
    'message',
  ])
    mocks[model].aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _min: { deleted_at: null },
    });
  return { service: new AdminOperationsService(db), mocks, queryRaw };
}

const firstWhere = (mock: jest.Mock, call = 0) =>
  (mock.mock.calls[call] as [{ where: Record<string, unknown> }])[0].where;

describe('stored objects', () => {
  it('are named by their folder, never by their file', () => {
    expect(
      folderOf('production/pdfs/usr_1/chat_2/1757000000000_secret_draft.pdf'),
    ).toBe('production/pdfs/usr_1/chat_2');
    expect(folderOf('loose.pdf')).toBe('');
  });

  it('come back from storage cleanup by folder, with when they are tried next or when they were given up on', async () => {
    const { service, mocks } = setup();
    mocks.storageDeletion.findMany.mockResolvedValue([
      {
        id: 'a',
        key: 'production/pdfs/usr_1/chat_2/1_secret_draft.pdf',
        reason: 'purge',
        attempts: 8,
        last_error: 'AccessDenied: Access Denied',
        next_attempt_at: ago(MINUTE),
        gave_up_at: ago(MINUTE),
        created_at: ago(MINUTE),
      },
      {
        id: 'b',
        key: 'production/recordings/usr_1/chat_2/2_talk.webm',
        reason: 'chat',
        attempts: 2,
        last_error: 'ServiceUnavailable: slow down',
        next_attempt_at: ago(-MINUTE),
        gave_up_at: null,
        created_at: ago(MINUTE),
      },
    ]);
    mocks.storageDeletion.count
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    mocks.issuedUpload.count.mockResolvedValueOnce(3).mockResolvedValueOnce(1);
    mocks.issuedUpload.findFirst.mockResolvedValue({
      issued_at: ago(30 * 60 * MINUTE),
    });
    const { storage } = await service.summary();
    const text = JSON.stringify(storage);
    expect(text).not.toContain('secret_draft');
    expect(text).not.toContain('talk.webm');
    expect(storage.deletions).toMatchObject({
      retrying: 1,
      gave_up: 1,
      max_attempts: 8,
    });
    expect(storage.deletions.rows[0]).toMatchObject({
      folder: 'production/pdfs/usr_1/chat_2',
      next_attempt_at: null,
    });
    expect(storage.deletions.rows[1].next_attempt_at).toEqual(ago(-MINUTE));
    expect(storage.uploads).toMatchObject({
      waiting: 3,
      due: 1,
      grace_hours: 24,
    });
    expect(storage.uploads.next_due_at).toEqual(
      new Date(ago(30 * 60 * MINUTE).getTime() + 24 * 60 * MINUTE),
    );
    expect(storage.last_purge).toBeNull();
  });
});

describe('background work', () => {
  it('lists failed papers and recordings outside the trash, with their sentence and their person', async () => {
    const { service, mocks } = setup();
    mocks.pDF.findMany.mockImplementation(
      (args: { where: { text_status: string } }) =>
        Promise.resolve(
          args.where.text_status === 'failed'
            ? [
                {
                  id: 'p',
                  file_name: 'Beiträge.pdf',
                  text_error:
                    'Reading this PDF took too long, so it was stopped.',
                  text_attempts: 2,
                  text_source: 'layer',
                  text_started_at: ago(MINUTE),
                  uploaded_at: ago(2 * MINUTE),
                  uploader: cantor,
                },
              ]
            : [],
        ),
    );
    const { papers } = await service.summary();
    expect(papers.failed).toEqual([
      expect.objectContaining({
        title: 'Beiträge.pdf',
        error: 'Reading this PDF took too long, so it was stopped.',
        attempts: 2,
        person: cantorRef,
      }),
    ]);
    for (const call of mocks.pDF.findMany.mock.calls as [
      { where: Record<string, unknown> },
    ][])
      expect(call[0].where.deleted_at).toBeNull();
    expect(firstWhere(mocks.recording.findMany).deleted_at).toBeNull();
    expect(firstWhere(mocks.pDF.groupBy).deleted_at).toBeNull();
  });

  it('tells a scan nobody holds from one being read', async () => {
    const { service, mocks } = setup();
    mocks.pDF.findMany.mockImplementation(
      (args: { where: { text_source?: string } }) =>
        Promise.resolve(
          args.where.text_source === 'optical'
            ? [
                {
                  id: 'held',
                  file_name: 'a.pdf',
                  optical_total: 40,
                  optical_done: 12,
                  optical_claimed_at: ago(MINUTE),
                  text_attempts: 1,
                  uploaded_at: ago(MINUTE),
                  uploader: cantor,
                },
                {
                  id: 'lost',
                  file_name: 'b.pdf',
                  optical_total: 40,
                  optical_done: 3,
                  optical_claimed_at: ago(10 * MINUTE),
                  text_attempts: 1,
                  uploaded_at: ago(MINUTE),
                  uploader: cantor,
                },
                {
                  id: 'new',
                  file_name: 'c.pdf',
                  optical_total: 0,
                  optical_done: 0,
                  optical_claimed_at: null,
                  text_attempts: 0,
                  uploaded_at: ago(MINUTE),
                  uploader: cantor,
                },
              ]
            : [],
        ),
    );
    const { papers } = await service.summary();
    expect(papers.optical_queue.map((row) => [row.id, row.waiting])).toEqual([
      ['held', false],
      ['lost', true],
      ['new', true],
    ]);
  });

  it('reports a linked source read that stopped renewing, and not one in progress', async () => {
    const { service, mocks } = setup();
    mocks.linkedSource.findMany.mockImplementation(
      (args: { where: { status: string } }) =>
        Promise.resolve(
          args.where.status === 'reading'
            ? [
                {
                  id: 'live',
                  title: 'euler-basel',
                  provider: 'github',
                  files_done: 1,
                  files_total: 4,
                  claimed_at: ago(MINUTE),
                  updated_at: ago(MINUTE),
                  adder: cantor,
                },
                {
                  id: 'stopped',
                  title: 'notes',
                  provider: 'google',
                  files_done: 0,
                  files_total: 9,
                  claimed_at: ago(60 * MINUTE),
                  updated_at: ago(60 * MINUTE),
                  adder: cantor,
                },
              ]
            : [],
        ),
    );
    const { connections } = await service.summary();
    expect(connections.reading).toBe(2);
    expect(connections.stopped.map((row) => row.id)).toEqual(['stopped']);
  });

  it('reads how long reads took as whole seconds, and nothing when nothing was read', async () => {
    const { service, queryRaw } = setup();
    queryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('?').includes('FROM pdfs')
          ? [{ kind: 'layer', done: 12n, median: 3.4, p90: 11.6 }]
          : [],
      ),
    );
    const { papers, recordings } = await service.summary();
    expect(papers.timing).toEqual([
      { kind: 'layer', done: 12, median_seconds: 3, p90_seconds: 12 },
    ]);
    expect(recordings.timing).toEqual([]);
  });
});

describe('the trash', () => {
  it('says when the first item of each kind is erased, and the soonest of all', async () => {
    const { service, mocks } = setup();
    mocks.chat.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _min: { deleted_at: ago(20 * 86_400_000) },
    });
    mocks.pDF.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _min: { deleted_at: ago(28 * 86_400_000) },
    });
    const { trash } = await service.summary();
    expect(trash.waiting).toBe(5);
    const chat = trash.kinds.find((row) => row.kind === 'chat')!;
    expect(chat.next_erase_at).toEqual(
      new Date(ago(20 * 86_400_000).getTime() + TRASH_MS),
    );
    expect(trash.next_erase_at).toEqual(
      new Date(ago(28 * 86_400_000).getTime() + TRASH_MS),
    );
    expect(
      trash.kinds.find((row) => row.kind === 'project')!.next_erase_at,
    ).toBeNull();
    expect(firstWhere(mocks.chat.aggregate)).toEqual({
      deleted_at: { not: null },
    });
  });
});
