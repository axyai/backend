import 'reflect-metadata';
import { LIVE_PDF_ANYWHERE } from '../../common/access/trash';
import {
  BadGatewayException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  firstArg,
  ids,
  pipeErrors,
  routesOf,
  world,
} from '../../common/access/fake-prisma.testing-spec';
import type { PrismaService } from '../../prisma/prisma.service';
import type { Paper } from '../papers/paper.types';
import type { PapersService } from '../papers/papers.service';
import {
  BulkDto,
  CreateTagDto,
  ImportDto,
  ListItemsDto,
  SaveItemDto,
  SavedCheckBodyDto,
  UpdateItemDto,
} from './dto/library.dto';
import { normalizeKey } from './catalogue';
import { LibraryController } from './library.controller';
import { LibraryMatchService } from './library-match.service';
import {
  folderAndBelow,
  itemOrder,
  itemWhere,
  searchWords,
} from './library-query';
import { LibraryTransferService, readFile } from './library-transfer.service';
import { LibraryService, pdfSuggestion } from './library.service';

const libs = {
  owner: { id: 'lib-owner', user_id: ids.owner, project_id: null },
  stranger: { id: 'lib-stranger', user_id: ids.stranger, project_id: null },
  project: { id: 'lib-project', user_id: null, project_id: ids.project },
};
const ITEM = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const PROJECT_ITEM = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const FOLDER = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const TAG = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const OTHER_TAG = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';

const catalogueRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'paper-1',
  paper_key: 'doi:10.1007/bf01464225',
  title: 'Idealtheorie in Ringbereichen',
  authors: ['Emmy Noether'],
  year: 1921,
  venue: 'Mathematische Annalen',
  abstract: null,
  doi: '10.1007/BF01464225',
  arxiv_id: null,
  arxiv_category: null,
  pmid: null,
  url: 'https://doi.org/10.1007/BF01464225',
  pdf_url: null,
  is_open: false,
  details: { volume: '83', pages: '24–66' },
  origin: 'index',
  pending_key: null,
  match_error: null,
  library_id: null,
  ...overrides,
});

const itemRow = (
  id: string,
  library: { id: string; user_id: string | null; project_id: string | null },
) => ({
  id,
  library_id: library.id,
  library,
  cite_key: 'noether1921idealtheorie',
  added_at: new Date('2026-11-01T00:00:00Z'),
  updated_at: new Date('2026-11-01T00:00:00Z'),
  note: null,
  read_status: 'unread',
  starred: false,
  paper: catalogueRow(),
  adder: null,
  pdf: null,
  folders: [],
  tags: [],
});

const served: Paper = {
  id: 'doi:10.1103/physrev.96.191',
  title: 'Conservation of Isotopic Spin and Isotopic Gauge Invariance',
  authors: ['C. N. Yang', 'R. L. Mills'],
  year: 1954,
  venue: 'Physical Review',
  abstract: null,
  doi: '10.1103/PhysRev.96.191',
  arxiv_id: null,
  arxiv_category: null,
  biblio: { volume: '96', issue: '1', pages: '191-195' },
  pmid: null,
  sources: ['crossref'],
  citation_count: null,
  open_access: { is_open: false, pdf_url: null },
  url: 'https://doi.org/10.1103/PhysRev.96.191',
};

function setup() {
  const w = world();
  const mocks = w.mocks;
  // The fake answers every model; $transaction runs its callback (or its list) against the same fake.
  const transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(prisma)
      : Promise.all(arg as Promise<unknown>[]),
  );
  const prisma: PrismaService = new Proxy(w.prisma, {
    get: (target, key) =>
      key === '$transaction'
        ? transaction
        : (target as unknown as Record<string | symbol, unknown>)[key],
  });
  mocks.library.findUnique.mockImplementation(
    (args: { where: { user_id?: string; project_id?: string } }) => {
      const row = Object.values(libs).find(
        (lib) =>
          (args.where.user_id && lib.user_id === args.where.user_id) ||
          (args.where.project_id && lib.project_id === args.where.project_id),
      );
      return Promise.resolve(row ?? null);
    },
  );
  mocks.library.create.mockImplementation(
    (args: { data: { user_id?: string; project_id?: string } }) =>
      Promise.resolve({
        id: `lib-${args.data.user_id ?? args.data.project_id}`,
      }),
  );
  const items = [
    itemRow(ITEM, libs.owner),
    itemRow(PROJECT_ITEM, libs.project),
  ];
  mocks.libraryItem.findUnique.mockImplementation(
    (args: { where: { id: string } }) =>
      Promise.resolve(items.find((item) => item.id === args.where.id) ?? null),
  );
  mocks.libraryItem.findUniqueOrThrow.mockImplementation(
    (args: { where: { id: string } }) =>
      Promise.resolve(items.find((item) => item.id === args.where.id)),
  );
  mocks.libraryItem.findMany.mockResolvedValue([]);
  mocks.libraryItem.count.mockResolvedValue(0);
  mocks.libraryFolder.findUnique.mockImplementation(
    (args: { where: { id: string } }) =>
      Promise.resolve(
        args.where.id === FOLDER
          ? {
              id: FOLDER,
              library_id: libs.owner.id,
              parent_id: null,
              name: 'Invariant theory',
              position: 0,
              created_at: new Date(),
              library: libs.owner,
            }
          : null,
      ),
  );
  mocks.libraryTag.findUnique.mockImplementation(
    (args: { where: { id?: string } }) => {
      if (args.where.id === TAG)
        return Promise.resolve({
          id: TAG,
          library_id: libs.owner.id,
          name: 'Classics',
          name_key: 'classics',
          color: 'amber',
          created_at: new Date(),
          library: libs.owner,
        });
      if (args.where.id === OTHER_TAG)
        return Promise.resolve({
          id: OTHER_TAG,
          library_id: libs.stranger.id,
          name: 'Mine',
          name_key: 'mine',
          color: 'blue',
          created_at: new Date(),
          library: libs.stranger,
        });
      return Promise.resolve(null);
    },
  );
  const papers = {
    servedPaper: jest.fn().mockReturnValue(null),
    lookup: jest.fn(),
  };
  const kick = jest.fn();
  const matcher = { kick } as unknown as LibraryMatchService;
  const service = new LibraryService(
    prisma,
    papers as unknown as PapersService,
    matcher,
  );
  const transfer = new LibraryTransferService(prisma, matcher);
  return {
    prisma,
    mocks,
    service,
    transfer,
    papers,
    kick,
    items,
    transaction,
  };
}

describe('library access', () => {
  it('shows the chat a paper is in only while the reader can still read that chat: removed from it, they see the paper and nothing of the chat', async () => {
    const t = setup();
    const pdf = {
      id: ids.pdf,
      chat_id: ids.chat,
      file_name: 'idealtheorie.pdf',
      is_active: true,
      deleted_at: null,
      chat: { title: 'Private seminar notes', deleted_at: null, project: null },
    };
    t.items[0].pdf = pdf as never;
    t.mocks.libraryItem.findMany.mockResolvedValue([t.items[0]]);
    t.mocks.libraryItem.count.mockResolvedValue(1);
    // Removed from the chat: the database finds no chat this person may read.
    t.mocks.chat.findMany.mockResolvedValue([]);
    const listed = await t.service.list(ids.owner, {});
    expect(listed.items[0].pdf).toBeNull();
    expect(JSON.stringify(listed)).not.toContain('Private seminar notes');
    expect((await t.service.get(ids.owner, ITEM)).pdf).toBeNull();
    // Asked about that chat only, for that reader, by the rule the chat routes use.
    const asked = (
      t.mocks.chat.findMany.mock.calls[0] as [
        { where: { id: { in: string[] }; OR: unknown[] } },
      ]
    )[0].where;
    expect(asked.id).toEqual({ in: [ids.chat] });
    expect(JSON.stringify(asked.OR)).toContain(ids.owner);
    // Still in the chat: the reader sees where the paper is.
    t.mocks.chat.findMany.mockResolvedValue([{ id: ids.chat }]);
    expect((await t.service.get(ids.owner, ITEM)).pdf).toMatchObject({
      chat_id: ids.chat,
      chat_title: 'Private seminar notes',
    });
  });

  it("answers 404 for another person's item, folder, and tag, whatever the action", async () => {
    const { service } = setup();
    await expect(service.get(ids.stranger, ITEM)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.update(ids.stranger, ITEM, { starred: true }),
    ).rejects.toThrow('That paper is not in your library');
    await expect(service.remove(ids.stranger, ITEM)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.updateFolder(ids.stranger, FOLDER, { name: 'Mine now' }),
    ).rejects.toThrow('That folder does not exist');
    await expect(service.deleteFolder(ids.stranger, FOLDER)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.updateTag(ids.stranger, TAG, { color: 'red' }),
    ).rejects.toThrow('That tag does not exist');
    await expect(service.deleteTag(ids.stranger, TAG)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.mergeTag(ids.owner, TAG, OTHER_TAG)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('answers 404 for a missing row the same way as for a hidden one', async () => {
    const { service } = setup();
    await expect(service.get(ids.owner, ids.missing)).rejects.toThrow(
      'That paper is not in your library',
    );
    await expect(service.updateTag(ids.owner, ids.missing, {})).rejects.toThrow(
      'That tag does not exist',
    );
  });

  it("lets a project's members read its library, its editors change it, and nobody else see it", async () => {
    const { service } = setup();
    await expect(service.get(ids.viewer, PROJECT_ITEM)).resolves.toMatchObject({
      id: PROJECT_ITEM,
    });
    await expect(
      service.update(ids.viewer, PROJECT_ITEM, { starred: true }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.update(ids.editor, PROJECT_ITEM, { starred: true }),
    ).resolves.toMatchObject({ id: PROJECT_ITEM });
    await expect(service.get(ids.stranger, PROJECT_ITEM)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.get(ids.inactive, PROJECT_ITEM)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.list(ids.stranger, { project: ids.project }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.createTag(ids.viewer, {
        name: 'Read first',
        project: ids.project,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('refuses a bulk action naming a paper from another library', async () => {
    const { service, mocks } = setup();
    mocks.libraryItem.findMany.mockResolvedValue([{ id: ITEM }]);
    await expect(
      service.bulk(ids.owner, {
        action: 'star',
        item_ids: [ITEM, PROJECT_ITEM],
      }),
    ).rejects.toThrow('Some of those papers are not in this library');
    expect(mocks.libraryItem.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to file a paper in a folder of another library', async () => {
    const { service, mocks } = setup();
    mocks.libraryFolder.findMany.mockResolvedValue([]);
    await expect(
      service.update(ids.owner, ITEM, { folder_ids: [FOLDER] }),
    ).rejects.toThrow('That folder does not exist');
    expect(mocks.libraryFolderItem.createMany).not.toHaveBeenCalled();
  });

  it('saves an upload only from a chat the person can read, and asks the reader only about such a PDF', async () => {
    const { service } = setup();
    await expect(
      service.saveOwn(ids.owner, { title: 'Notes', pdf_id: ids.otherPdf }),
    ).rejects.toThrow(NotFoundException);
    await expect(service.forPdf(ids.owner, ids.otherPdf)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('keeps imports and exports inside the library', async () => {
    const { transfer, mocks } = setup();
    mocks.libraryFolder.findFirst.mockResolvedValue(null);
    await expect(
      transfer.import(ids.owner, {
        text: '@article{a, title={A}}',
        folder_id: FOLDER,
      }),
    ).rejects.toThrow('That folder does not exist');
    mocks.libraryFolder.findMany.mockResolvedValue([]);
    await expect(
      transfer.export(ids.owner, { format: 'bibtex', folder_id: FOLDER }),
    ).rejects.toThrow('That folder does not exist');
    mocks.libraryItem.count.mockResolvedValue(1);
    await expect(
      transfer.export(ids.owner, {
        format: 'bibtex',
        item_ids: [ITEM, PROJECT_ITEM],
      }),
    ).rejects.toThrow('Some of those papers are not in this library');
  });
});

describe('saving trusts only what the server fetched', () => {
  it('writes the catalogue row from a paper the server served, never asking again', async () => {
    const { service, mocks, papers } = setup();
    papers.servedPaper.mockReturnValue(served);
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    mocks.catalogPaper.upsert.mockResolvedValue(
      catalogueRow({
        id: 'paper-ym',
        paper_key: served.id,
        title: served.title,
        authors: served.authors,
        year: served.year,
      }),
    );
    mocks.libraryItem.create.mockResolvedValue({ id: ITEM });
    const result = await service.save(ids.owner, 'doi:10.1103/PhysRev.96.191');
    expect(result.created).toBe(true);
    expect(papers.lookup).not.toHaveBeenCalled();
    const upsert = firstArg<{
      where: { paper_key: string };
      create: Record<string, unknown>;
    }>(mocks.catalogPaper.upsert);
    expect(upsert.where.paper_key).toBe('doi:10.1103/physrev.96.191');
    expect(upsert.create).toMatchObject({
      title: served.title,
      authors: served.authors,
      origin: 'index',
      first_author: 'yang',
      details: { volume: '96', issue: '1', pages: '191–195' },
    });
    const create = firstArg<{
      data: Record<string, unknown>;
    }>(mocks.libraryItem.create);
    expect(create.data).toMatchObject({
      library_id: libs.owner.id,
      paper_id: 'paper-ym',
      added_by: ids.owner,
      cite_key: 'yang1954conservation',
    });
  });

  it('looks a DOI up when the server has not served it, and uses a catalogue row the indexes wrote', async () => {
    const { service, mocks, papers } = setup();
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    mocks.catalogPaper.findUnique.mockResolvedValue(null);
    papers.lookup.mockResolvedValue({ paper: served });
    mocks.catalogPaper.upsert.mockResolvedValue(
      catalogueRow({ id: 'paper-ym' }),
    );
    mocks.libraryItem.create.mockResolvedValue({ id: ITEM });
    await service.save(ids.owner, 'doi:10.1103/physrev.96.191');
    expect(papers.lookup).toHaveBeenCalledWith('10.1103/physrev.96.191');

    const second = setup();
    second.mocks.libraryItem.findFirst.mockResolvedValue(null);
    second.mocks.catalogPaper.findUnique.mockResolvedValue(catalogueRow());
    second.mocks.libraryItem.create.mockResolvedValue({ id: ITEM });
    await second.service.save(ids.owner, 'doi:10.1007/BF01464225');
    expect(second.papers.lookup).not.toHaveBeenCalled();
    expect(second.mocks.catalogPaper.upsert).not.toHaveBeenCalled();
  });

  it("does not take a person's own row for an index's, and passes the indexes' refusal on", async () => {
    const { service, mocks, papers } = setup();
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    mocks.catalogPaper.findUnique.mockResolvedValue(
      catalogueRow({ origin: 'person' }),
    );
    papers.lookup.mockRejectedValue(
      new BadGatewayException(
        'None of the paper indexes answered. Try again in a minute.',
      ),
    );
    await expect(
      service.save(ids.owner, 'doi:10.1007/BF01464225'),
    ).rejects.toThrow('None of the paper indexes answered');
    expect(mocks.libraryItem.create).not.toHaveBeenCalled();
  });

  it("refuses ids search never gives, and an index's own id it no longer remembers", async () => {
    const { service, mocks } = setup();
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    await expect(service.save(ids.owner, 'own:1234')).rejects.toThrow(
      'not the id of a paper from search',
    );
    await expect(
      service.save(ids.owner, 'javascript:alert(1)'),
    ).rejects.toThrow('not the id of a paper from search');
    await expect(
      service.save(ids.owner, 'openalex:W2741809807'),
    ).rejects.toThrow('Search for it again');
  });

  it('answers the paper already saved instead of a second copy', async () => {
    const { service, mocks, papers } = setup();
    mocks.libraryItem.findFirst.mockResolvedValue({ id: ITEM });
    const result = await service.save(ids.owner, 'doi:10.1007/BF01464225');
    expect(result).toMatchObject({ created: false, item: { id: ITEM } });
    expect(papers.lookup).not.toHaveBeenCalled();
    expect(mocks.libraryItem.create).not.toHaveBeenCalled();
  });

  it('keeps a typed paper private to the library and queues its DOI for matching', async () => {
    const { service, mocks, kick } = setup();
    mocks.catalogPaper.findUnique.mockResolvedValue(null);
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    mocks.catalogPaper.create.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'own-1', ...args.data }),
    );
    mocks.libraryItem.create.mockResolvedValue({ id: ITEM });
    await service.saveOwn(ids.owner, {
      title: 'Invariante Variationsprobleme',
      authors: ['Emmy Noether'],
      year: 1918,
      doi: 'https://doi.org/10.1007/BF01464225',
    });
    const data = firstArg<{
      data: Record<string, unknown>;
    }>(mocks.catalogPaper.create).data;
    expect(data).toMatchObject({
      origin: 'person',
      library_id: libs.owner.id,
      pending_key: 'doi:10.1007/bf01464225',
      doi: '10.1007/BF01464225',
    });
    expect(String(data.paper_key)).toMatch(/^own:/);
    expect(kick).toHaveBeenCalled();
    await expect(
      service.saveOwn(ids.owner, { title: 'x', doi: 'not a doi' }),
    ).rejects.toThrow('is not a DOI');
  });

  it('will not edit the details of a paper the indexes know', async () => {
    const { service, mocks } = setup();
    mocks.catalogPaper.findUnique.mockResolvedValue(catalogueRow());
    await expect(
      service.updatePaper(ids.owner, ITEM, { title: 'Something else' }),
    ).rejects.toThrow('come from the scholarly indexes');
    expect(mocks.catalogPaper.update).not.toHaveBeenCalled();
  });
});

describe('a library made on first use', () => {
  it('reads the row another request made when two make it at once', async () => {
    const { service, mocks } = setup();
    const { Prisma } = await import('../../../generated/prisma/client');
    mocks.library.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'lib-made' });
    mocks.library.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await service.list(ids.editor, {});
    expect(firstArg<{ where: unknown }>(mocks.libraryItem.count)).toMatchObject(
      {
        where: { library_id: 'lib-made' },
      },
    );
  });
});

describe('"is it saved" for a page of results', () => {
  it('matches by id, by DOI in any case, and by arXiv id, in one query', async () => {
    const { service, mocks } = setup();
    mocks.libraryItem.findMany.mockResolvedValue([
      {
        id: 'item-a',
        paper: {
          paper_key: 'doi:10.1007/bf01464225',
          doi: '10.1007/BF01464225',
          arxiv_id: null,
        },
      },
      {
        id: 'item-b',
        paper: { paper_key: 'own:xyz', doi: null, arxiv_id: 'hep-th/9711200' },
      },
    ]);
    const { saved } = await service.saved(ids.owner, [
      'doi:10.1007/BF01464225',
      'arxiv:hep-th/9711200v1',
      'openalex:W1',
      'nonsense',
    ]);
    expect(saved).toEqual({
      'doi:10.1007/BF01464225': 'item-a',
      'arxiv:hep-th/9711200v1': 'item-b',
    });
    expect(mocks.libraryItem.findMany).toHaveBeenCalledTimes(1);
  });

  it('takes the ids in a body whole, so a DOI with a comma is checked as one id', async () => {
    expect(
      await pipeErrors(SavedCheckBodyDto, {
        ids: [
          'doi:10.1002/(sici)1097-0258(19980430)17:8<857::aid-sim777>3.0.co;2-e',
          'doi:10.1000/a,b',
        ],
      }),
    ).toEqual([]);
    expect(await pipeErrors(SavedCheckBodyDto, { ids: [] })).toEqual([
      'Give at least one paper id.',
    ]);
    expect(
      await pipeErrors(SavedCheckBodyDto, { ids: 'doi:10.1/x' }),
    ).toContain('Give the ids of the papers to check.');
  });

  it('starts an uploaded PDF’s details from the file’s own title and authors, else from its name', () => {
    expect(
      pdfSuggestion('scan_0042.pdf', {
        document: {
          title: 'Idealtheorie in Ringbereichen',
          authors: ['Emmy Noether'],
        },
      }),
    ).toEqual({
      title: 'Idealtheorie in Ringbereichen',
      authors: ['Emmy Noether'],
      from: 'file',
    });
    expect(pdfSuggestion('noether_1921_idealtheorie.pdf', null)).toEqual({
      title: 'noether 1921 idealtheorie',
      authors: [],
      from: 'name',
    });
    expect(pdfSuggestion('a.pdf', [{ legacy: 'sections' }]).from).toBe('name');
  });

  it('normalizes the ids search gives', () => {
    expect(normalizeKey('doi:10.1007/BF01464225')).toBe(
      'doi:10.1007/bf01464225',
    );
    expect(normalizeKey('arxiv:hep-th/9711200v2')).toBe('arxiv:hep-th/9711200');
    expect(normalizeKey('pmid:00123')).toBe('pmid:123');
    expect(normalizeKey('openalex:W2741809807')).toBe('openalex:W2741809807');
    expect(normalizeKey('doi:not-a-doi')).toBeNull();
    expect(normalizeKey('file:///etc/passwd')).toBeNull();
  });
});

describe('import', () => {
  const FILE = String.raw`@article{noether1921, author={Noether, Emmy}, title={Idealtheorie in {R}ingbereichen}, journal={Math. Ann.}, year=1921, doi={10.1007/BF01464225}}
@article{again, author={Noether, Emmy}, title={Idealtheorie in Ringbereichen}, journal={Math. Ann.}, year=1921, doi={10.1007/bf01464225}}
@book{weyl1939, author={Weyl, Hermann}, title={The Classical Groups}, publisher={Princeton University Press}, year=1939, annote={Chapter II: the first main theorem for $\mathrm{O}(n)$.}}
@misc{maldacena, author={Maldacena, Juan}, title={The large {$N$} limit}, eprint={hep-th/9711200}, archivePrefix={arXiv}, year=1997}
@article{wigner, author={Wigner, E.}, title={On unitary representations of the inhomogeneous {L}orentz group}, journal={Ann. of Math.}, year=1939}
@article{broken, title={No end`;

  it('reports each entry and writes what it saved in one transaction', async () => {
    const { transfer, mocks, kick, transaction } = setup();
    mocks.libraryItem.findMany.mockResolvedValue([
      {
        id: 'item-w',
        cite_key: 'wigner1939unitary',
        paper: {
          title:
            'On unitary representations of the inhomogeneous Lorentz group',
          doi: null,
          arxiv_id: null,
          sort_title:
            'on unitary representations of the inhomogeneous lorentz group',
          year: 1939,
          first_author: 'wigner',
        },
      },
      {
        id: 'item-x',
        cite_key: 'weyl1939',
        paper: {
          title: 'Something else',
          doi: null,
          arxiv_id: null,
          sort_title: 'something else',
          year: 1950,
          first_author: 'weyl',
        },
      },
    ]);
    mocks.catalogPaper.findMany.mockResolvedValue([
      { id: 'paper-1', paper_key: 'doi:10.1007/bf01464225' },
    ]);
    const report = await transfer.import(ids.owner, { text: FILE });
    expect(report).toMatchObject({
      format: 'bibtex',
      saved: 3,
      duplicates: 2,
      unreadable: 1,
      matching: 1,
    });
    expect(report.entries.map((entry) => entry.status)).toEqual([
      'saved',
      'duplicate',
      'saved',
      'saved',
      'duplicate',
      'unreadable',
    ]);
    expect(report.entries[1].message).toMatch(/twice/);
    expect(report.entries[4]).toMatchObject({
      item_id: 'item-w',
      message:
        'Already in the library as “On unitary representations of the inhomogeneous Lorentz group”.',
    });
    expect(report.entries[5].message).toMatch(/never closed/);
    expect(transaction).toHaveBeenCalledTimes(1);
    const items = firstArg<{
      data: Array<Record<string, unknown>>;
    }>(mocks.libraryItem.createMany).data;
    // The catalogue already knew the DOI: linked, no private row, no matching.
    expect(items[0]).toMatchObject({
      paper_id: 'paper-1',
      cite_key: 'noether1921',
    });
    // The file's key was taken in the library, so one is made.
    expect(items[1]).toMatchObject({
      cite_key: 'weyl1939classical',
      note: 'Chapter II: the first main theorem for $\\mathrm{O}(n)$.',
    });
    expect(items[2]).toMatchObject({ cite_key: 'maldacena' });
    const papers = firstArg<{
      data: Array<Record<string, unknown>>;
    }>(mocks.catalogPaper.createMany).data;
    expect(papers).toHaveLength(2);
    expect(papers[1]).toMatchObject({
      origin: 'person',
      pending_key: 'arxiv:hep-th/9711200',
      title: 'The large $N$ limit',
      arxiv_id: 'hep-th/9711200',
    });
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it('refuses a file with no entries in words', async () => {
    const { transfer } = setup();
    await expect(
      transfer.import(ids.owner, { text: 'just some words' }),
    ).rejects.toThrow('No entries were found');
    await expect(transfer.import(ids.owner, { text: '[]' })).rejects.toThrow(
      'The file has no items',
    );
  });

  it('tells the formats apart', () => {
    expect(readFile('TY  - JOUR\nTI  - X\nER  - \n', 'auto').format).toBe(
      'ris',
    );
    expect(
      readFile('[{"id":"a","type":"book","title":"X"}]', 'auto').format,
    ).toBe('csl');
    expect(readFile('@book{a, title={X}}', 'auto').format).toBe('bibtex');
    expect(() => readFile('{not json', 'csl')).toThrow('not valid JSON');
  });
});

describe('export', () => {
  it('writes the library under its citation keys, with tags as keywords', async () => {
    const { transfer, mocks } = setup();
    mocks.libraryItem.findMany.mockResolvedValue([
      {
        cite_key: 'noether1921idealtheorie',
        note: 'Every ascending chain stops.',
        paper: catalogueRow(),
        tags: [{ tag: { name: 'Ring theory' } }, { tag: { name: 'Classics' } }],
      },
    ]);
    const result = await transfer.export(ids.owner, {
      format: 'bibtex',
      notes: true,
    });
    expect(result).toMatchObject({
      file_name: 'library.bib',
      count: 1,
      content_type: 'application/x-bibtex',
    });
    expect(result.content).toContain('@article{noether1921idealtheorie,');
    expect(result.content).toContain('keywords = {Classics, Ring theory}');
    expect(result.content).toContain(
      'annote   = {Every ascending chain stops.}',
    );
    expect(result.content).toContain('pages    = {24--66}');
    const ris = await transfer.export(ids.owner, { format: 'ris' });
    expect(ris.content).toContain('TY  - JOUR');
    expect(ris.content).not.toContain('N1  -');
  });
});

describe('matching imports with the indexes', () => {
  function matcherWith(lookup: jest.Mock) {
    const { prisma, mocks } = setup();
    const service = new LibraryMatchService(prisma, {
      lookup,
    } as unknown as PapersService);
    return { service, mocks };
  }

  it('moves the item onto the catalogue row the lookup wrote, and drops the private row', async () => {
    const lookup = jest.fn().mockResolvedValue({ paper: served });
    const { service, mocks } = matcherWith(lookup);
    mocks.catalogPaper.findFirst.mockResolvedValue({
      id: 'own-1',
      pending_key: 'doi:10.1103/physrev.96.191',
      match_attempts: 0,
      library_id: libs.owner.id,
    });
    mocks.catalogPaper.findUnique.mockResolvedValue(null);
    mocks.catalogPaper.upsert.mockResolvedValue({
      id: 'paper-ym',
      arxiv_id: null,
    });
    mocks.libraryItem.findMany.mockResolvedValue([
      {
        id: ITEM,
        library_id: libs.owner.id,
        note: null,
        starred: false,
        read_status: 'unread',
        pdf_id: null,
        folders: [],
        tags: [],
      },
    ]);
    mocks.libraryItem.findFirst.mockResolvedValue(null);
    await expect(service.step()).resolves.toBe(true);
    expect(lookup).toHaveBeenCalledWith('10.1103/physrev.96.191');
    expect(mocks.libraryItem.update).toHaveBeenCalledWith({
      where: { id: ITEM },
      data: { paper_id: 'paper-ym' },
    });
    expect(mocks.catalogPaper.delete).toHaveBeenCalledWith({
      where: { id: 'own-1' },
    });
  });

  it('joins an imported copy into the paper the library already has', async () => {
    const lookup = jest.fn().mockResolvedValue({ paper: served });
    const { service, mocks } = matcherWith(lookup);
    mocks.catalogPaper.findFirst.mockResolvedValue({
      id: 'own-1',
      pending_key: 'doi:10.1103/physrev.96.191',
      match_attempts: 0,
      library_id: libs.owner.id,
    });
    mocks.catalogPaper.upsert.mockResolvedValue({
      id: 'paper-ym',
      arxiv_id: null,
    });
    mocks.libraryItem.findMany.mockResolvedValue([
      {
        id: 'imported',
        library_id: libs.owner.id,
        note: 'From the file.',
        starred: true,
        read_status: 'read',
        pdf_id: null,
        folders: [{ folder_id: FOLDER }],
        tags: [{ tag_id: TAG }],
      },
    ]);
    mocks.libraryItem.findFirst.mockResolvedValue({
      id: ITEM,
      note: 'Mine.',
      starred: false,
      read_status: 'reading',
      pdf_id: null,
    });
    await service.step();
    expect(mocks.libraryItem.update).toHaveBeenCalledWith({
      where: { id: ITEM },
      data: {
        note: 'Mine.\n\nFrom the file.',
        starred: true,
        read_status: 'read',
        pdf_id: null,
      },
    });
    expect(mocks.libraryFolderItem.createMany).toHaveBeenCalledWith({
      data: [{ folder_id: FOLDER, item_id: ITEM }],
      skipDuplicates: true,
    });
    expect(mocks.libraryItemTag.createMany).toHaveBeenCalledWith({
      data: [{ tag_id: TAG, item_id: ITEM }],
      skipDuplicates: true,
    });
    expect(mocks.libraryItem.delete).toHaveBeenCalledWith({
      where: { id: 'imported' },
    });
  });

  it('keeps the file’s details when no index knows the identifier, and retries when none answered', async () => {
    const missing = matcherWith(
      jest.fn().mockRejectedValue(new NotFoundException('No paper was found.')),
    );
    missing.mocks.catalogPaper.findFirst.mockResolvedValue({
      id: 'own-1',
      pending_key: 'arxiv:2401.99999',
      match_attempts: 0,
      library_id: libs.owner.id,
    });
    await missing.service.step();
    expect(
      firstArg<{ where: unknown; data: unknown }>(
        missing.mocks.catalogPaper.update,
      ),
    ).toMatchObject({
      where: { id: 'own-1' },
      data: {
        pending_key: null,
        match_error:
          'No paper index knows the arXiv id 2401.99999. The details from your file are kept.',
      },
    });

    const down = matcherWith(
      jest.fn().mockRejectedValue(new BadGatewayException('None answered.')),
    );
    down.mocks.catalogPaper.findFirst.mockResolvedValue({
      id: 'own-1',
      pending_key: 'doi:10.1/x',
      match_attempts: 1,
      library_id: libs.owner.id,
    });
    await down.service.step();
    expect(
      firstArg<{ where: unknown; data: unknown }>(
        down.mocks.catalogPaper.update,
      ),
    ).toMatchObject({
      where: { id: 'own-1' },
      data: { match_attempts: 2 },
    });
    expect(
      firstArg<{ data: Record<string, unknown> }>(
        down.mocks.catalogPaper.update,
      ).data.pending_key,
    ).toBeUndefined();

    const last = matcherWith(
      jest.fn().mockRejectedValue(new BadGatewayException('None answered.')),
    );
    last.mocks.catalogPaper.findFirst.mockResolvedValue({
      id: 'own-1',
      pending_key: 'doi:10.1/x',
      match_attempts: 4,
      library_id: libs.owner.id,
    });
    await last.service.step();
    expect(
      firstArg<{ data: Record<string, unknown> }>(
        last.mocks.catalogPaper.update,
      ).data,
    ).toMatchObject({
      pending_key: null,
      match_error:
        'The paper indexes did not answer. The details from your file are kept.',
    });
  });

  it('answers false when nothing is waiting', async () => {
    const { service, mocks } = matcherWith(jest.fn());
    mocks.catalogPaper.findFirst.mockResolvedValue(null);
    await expect(service.step()).resolves.toBe(false);
  });
});

describe('list filters and sorts', () => {
  it('builds one condition per filter, every word searched across the fields', () => {
    const where = itemWhere('lib', {
      folder: 'none',
      tags: ['t1', 't2'],
      status: 'reading',
      starred: true,
      year_from: 1900,
      year_to: 1950,
      has_pdf: true,
      q: 'Noether "chain"',
    });
    expect(where.library_id).toBe('lib');
    const and = where.AND as unknown[];
    expect(and).toEqual(
      expect.arrayContaining([
        { folders: { none: {} } },
        { tags: { some: { tag_id: 't1' } } },
        { tags: { some: { tag_id: 't2' } } },
        { read_status: 'reading' },
        { starred: true },
        { paper: { year: { gte: 1900, lte: 1950 } } },
        // A paper counts only while it and its chat are in use (common/access/trash.ts).
        { pdf: { is: LIVE_PDF_ANYWHERE } },
      ]),
    );
    const words = and.filter(
      (condition) => (condition as { OR?: unknown[] }).OR?.length === 8,
    );
    expect(words).toHaveLength(2);
    expect(JSON.stringify(words[0])).toContain(
      '"note":{"contains":"Noether","mode":"insensitive"}',
    );
    expect(itemWhere('lib', {})).toEqual({ library_id: 'lib' });
    expect(searchWords(' a  b c d e f g h i j ')).toHaveLength(8);
  });

  it('takes a folder with its subfolders at any depth when asked', () => {
    const rows = [
      { id: 'a', parent_id: null },
      { id: 'b', parent_id: 'a' },
      { id: 'c', parent_id: 'b' },
      { id: 'd', parent_id: null },
    ];
    expect(folderAndBelow('a', rows).sort()).toEqual(['a', 'b', 'c']);
    expect(folderAndBelow('d', rows)).toEqual(['d']);
    expect(folderAndBelow('elsewhere', rows)).toEqual(['elsewhere']);
    expect(itemWhere('lib', { folder: 'a', folders: ['a', 'b'] }).AND).toEqual([
      { folders: { some: { folder_id: { in: ['a', 'b'] } } } },
    ]);
  });

  it('sorts with unknown years and authors last, and a stable tie-break', () => {
    expect(itemOrder('year')[0]).toEqual({
      paper: { year: { sort: 'desc', nulls: 'last' } },
    });
    expect(itemOrder('author', 'desc')[0]).toEqual({
      paper: { first_author: { sort: 'desc', nulls: 'last' } },
    });
    expect(itemOrder('title')[0]).toEqual({ paper: { sort_title: 'asc' } });
    expect(itemOrder()).toEqual([{ added_at: 'desc' }, { id: 'asc' }]);
    expect(itemOrder('added', 'asc')[0]).toEqual({ added_at: 'asc' });
  });
});

describe('the routes', () => {
  it('are the documented ones', () => {
    expect(routesOf(LibraryController).sort()).toEqual(
      [
        'GET libraries',
        'GET /',
        'GET items',
        'GET saved',
        'POST saved',
        'GET pdf/:pdfId',
        'GET items/:id',
        'POST items',
        'POST items/own',
        'POST items/bulk',
        'PATCH items/:id',
        'PATCH items/:id/paper',
        'DELETE items/:id',
        'POST folders',
        'PATCH folders/:id',
        'DELETE folders/:id',
        'POST tags',
        'PATCH tags/:id',
        'DELETE tags/:id',
        'POST tags/:id/merge',
        'POST import',
        'POST export',
      ].sort(),
    );
  });

  it('refuse bad input with sentences', async () => {
    expect(await pipeErrors(SaveItemDto, { paper_id: '' })).toContain(
      'Say which paper to save: the id paper search gave it.',
    );
    expect(
      await pipeErrors(ListItemsDto, { sort: 'cited' }, 'query'),
    ).toContain('Sort by added, year, title, or author.');
    expect(
      await pipeErrors(
        ListItemsDto,
        { folder: 'none', tags: 'not-a-uuid', starred: 'maybe' },
        'query',
      ),
    ).toEqual(['Each tag must be a tag id.', 'Starred must be true or false.']);
    expect(
      await pipeErrors(UpdateItemDto, {
        read_status: 'skimmed',
        cite_key: 'has space',
      }),
    ).toEqual([
      'The reading state is unread, reading, or read.',
      'A citation key is 1 to 100 characters with no spaces, commas, braces, quotes, or #%~=\\.',
    ]);
    expect(
      await pipeErrors(UpdateItemDto, { note: 'x'.repeat(20_001) }),
    ).toEqual(['Keep the note under 20,000 characters.']);
    expect(
      await pipeErrors(CreateTagDto, { name: 'Classics', color: 'magenta' }),
    ).toEqual([
      'The color is one of grey, red, orange, amber, green, teal, blue, indigo, purple, pink.',
    ]);
    expect(await pipeErrors(BulkDto, { action: 'tag', item_ids: [] })).toEqual(
      expect.arrayContaining(['Choose at least one paper.', 'Say which tag.']),
    );
    expect(
      await pipeErrors(ImportDto, { text: 'x'.repeat(2_000_001) }),
    ).toEqual(['The file is larger than 2 MB. Split it and import the parts.']);
    expect(
      await pipeErrors(SaveItemDto, {
        paper_id: 'doi:10.1/x',
        project: 'nope',
      }),
    ).toEqual(['The project must be a project id.']);
  });
});
