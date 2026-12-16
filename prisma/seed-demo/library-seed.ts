/**
 * Writes the libraries of library.ts without asking any index: each paper's shared catalogue row is made from the citation in library.ts through the library's own `catalogueData` (a row someone saved already is used as it is), and a paper with no DOI or arXiv id is the library's own row. Cite keys come from the library's own rules (citation.ts). An item opens the PDF of its paper when that PDF was brought into a chat. The Farb and Margalit book is the tester's Zotero import: a Zotero connection with the records a sync keeps, its token sealed under CONNECTIONS_TOKEN_KEY and good for nothing at Zotero, so a "Sync now" is refused there rather than reading anyone's library. Every row carries a fixed id.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { sealToken, tokenKey } from '../../src/connections/oauth';
import { catalogueData } from '../../src/modules/library/catalogue';
import { baseCiteKey, uniqueCiteKey } from '../../src/modules/library/citation';
import { familyKey, titleKey } from '../../src/modules/papers/identifiers';
import { familyName } from '../../src/modules/library/names';
import type { Paper } from '../../src/modules/papers/paper.types';
import { upsert, type Row } from './db';
import {
  LIBRARIES,
  PAPERS,
  type CataloguePaper,
  type LibrarySpec,
} from './library';
import { DAY, DEMO_ID_PREFIX, demoId, TESTER, TESTER_ID } from './model';
import { SCAN_PDF_ID } from './extras-seed';
import { pdfIdOf } from './papers-seed';
import { paperByKey } from './papers';
import { personId } from './people';
import { projectIdOf, type World } from './world';

export const libraryIdOf = (spec: LibrarySpec) => demoId(`library:${spec.key}`);
const ZOTERO_CONNECTION = demoId('connection:tester:zotero');

const keyOf = (p: CataloguePaper) =>
  p.doi ? `doi:${p.doi.toLowerCase()}` : `arxiv:${p.arxiv}`;

/** The paper as the indexes would describe it, so the catalogue row is made by the library's own function. */
function asPaper(p: CataloguePaper): Paper {
  return {
    id: keyOf(p),
    title: p.title,
    authors: p.authors,
    year: p.year,
    venue: p.venue,
    abstract: null,
    doi: p.doi ?? null,
    arxiv_id: p.arxiv ?? null,
    arxiv_category: p.category ?? null,
    biblio: p.details
      ? {
          volume: p.details.volume ?? null,
          issue: p.details.issue ?? null,
          pages: p.details.pages ?? null,
        }
      : null,
    pmid: null,
    sources: [],
    citation_count: null,
    open_access: {
      is_open: Boolean(p.arxiv),
      pdf_url: p.arxiv ? `https://arxiv.org/pdf/${p.arxiv}` : null,
    },
    url: p.doi
      ? `https://doi.org/${p.doi}`
      : p.arxiv
        ? `https://arxiv.org/abs/${p.arxiv}`
        : null,
  };
}

/** The library's own row for a paper the indexes do not key: Riemann's 1859 paper, a book. */
function ownRow(
  ref: string,
  p: CataloguePaper,
  libraryId: string,
  now: number,
): Row {
  const id = demoId(`paper:own:${libraryId}:${ref}`);
  return {
    id,
    paper_key: `own:${id}`,
    doi: null,
    arxiv_id: null,
    pmid: null,
    title: p.title,
    authors: p.authors,
    authors_text: p.authors.join(', '),
    first_author: p.authors.length ? familyKey(familyName(p.authors[0])) : null,
    sort_title: titleKey(p.title),
    year: p.year,
    venue: p.venue,
    abstract: null,
    url: null,
    pdf_url: null,
    is_open: false,
    arxiv_category: null,
    details: p.details ?? null,
    snapshot: null,
    origin: 'person',
    library_id: libraryId,
    pending_key: null,
    created_at: new Date(now - 60 * DAY),
    updated_at: new Date(now - 60 * DAY),
  };
}

export async function seedLibraries(
  db: PrismaClient,
  world: World,
  log: (line: string) => void,
) {
  const now = world.now.getTime();

  /* The shared catalogue: one row per paper, made only where none exists. */
  const shared = [
    ...new Set(LIBRARIES.flatMap((l) => l.items.map((i) => i.ref))),
  ].filter((ref) => !PAPERS[ref].own);
  const catalogue: Row[] = shared.map((ref) => {
    const data = catalogueData(asPaper(PAPERS[ref]));
    return {
      id: demoId(`paper:${data.paper_key}`),
      ...data,
      details: data.details ?? null,
      library_id: null,
      pending_key: null,
      created_at: new Date(now - 60 * DAY),
      updated_at: new Date(now - 60 * DAY),
    };
  });
  await upsert(db, 'papers', catalogue, { key: ['paper_key'], nothing: true });
  const stored = await db.catalogPaper.findMany({
    where: { paper_key: { in: catalogue.map((c) => c.paper_key as string) } },
    select: { id: true, paper_key: true },
  });
  const paperId = new Map(stored.map((s) => [s.paper_key, s.id]));

  // The tester's own library may already exist (the app makes one on first use); its id is kept.
  const testerLibrary = await db.library.findUnique({
    where: { user_id: TESTER_ID },
    select: { id: true },
  });
  const pdfs = new Set(
    (
      await db.pDF.findMany({
        where: { id: { startsWith: DEMO_ID_PREFIX } },
        select: { id: true },
      })
    ).map((p) => p.id),
  );
  const pdfOf = (p: CataloguePaper) => {
    if (!p.pdf) return null;
    const id = p.pdf === 'scan' ? SCAN_PDF_ID : pdfIdOf(paperByKey.get(p.pdf)!);
    return pdfs.has(id) ? id : null;
  };

  const libraries: Row[] = [];
  const own: Row[] = [];
  const folders: Row[] = [];
  const tags: Row[] = [];
  const items: Row[] = [];
  const folderItems: Row[] = [];
  const itemTags: Row[] = [];
  const itemIds = new Map<string, string>();
  const folderIds = new Map<string, string>();
  for (const spec of LIBRARIES) {
    const mine = spec.owner === TESTER && !spec.project;
    const libraryId =
      mine && testerLibrary ? testerLibrary.id : libraryIdOf(spec);
    if (libraryId === libraryIdOf(spec))
      libraries.push({
        id: libraryId,
        user_id: spec.project ? null : personId(spec.owner),
        project_id: spec.project ? projectIdOf(spec.owner) : null,
        created_at: new Date(now - 60 * DAY),
      });
    spec.folders.forEach((f, i) => {
      const id = demoId(`folder:${spec.key}:${f.key}`);
      folderIds.set(`${spec.key}:${f.key}`, id);
      folders.push({
        id,
        library_id: libraryId,
        parent_id: f.parent ? demoId(`folder:${spec.key}:${f.parent}`) : null,
        name: f.name,
        position: i,
        created_at: new Date(now - 60 * DAY),
        updated_at: new Date(now - 60 * DAY),
      });
    });
    for (const t of spec.tags)
      tags.push({
        id: demoId(`tag:${spec.key}:${t.key}`),
        library_id: libraryId,
        name: t.name,
        name_key: t.name.toLowerCase(),
        color: t.color,
        created_at: new Date(now - 60 * DAY),
        updated_at: new Date(now - 60 * DAY),
      });
    // Cite keys the library's other items already use are taken.
    const ours = spec.items.map((i) => demoId(`libitem:${spec.key}:${i.ref}`));
    const taken = new Set(
      (
        await db.libraryItem.findMany({
          where: { library_id: libraryId, id: { notIn: ours } },
          select: { cite_key: true },
        })
      ).map((x) => x.cite_key.toLowerCase()),
    );
    for (const item of spec.items) {
      const p = PAPERS[item.ref];
      let paper: string | undefined;
      if (p.own) {
        const row = ownRow(item.ref, p, libraryId, now);
        own.push(row);
        paper = row.id as string;
      } else paper = paperId.get(keyOf(p));
      if (!paper) continue;
      const id = demoId(`libitem:${spec.key}:${item.ref}`);
      itemIds.set(`${spec.key}:${item.ref}`, id);
      const added = new Date(
        now - item.day * DAY - ((item.ref.length * 37) % 600) * 60_000,
      );
      items.push({
        id,
        library_id: libraryId,
        paper_id: paper,
        added_by: personId(spec.project ? 'noether' : spec.owner),
        added_at: added,
        updated_at: added,
        note: item.note ?? null,
        read_status: item.read_status ?? 'unread',
        starred: Boolean(item.starred),
        cite_key: uniqueCiteKey(
          baseCiteKey({ authors: p.authors, year: p.year, title: p.title }),
          taken,
        ),
        pdf_id: pdfOf(p),
      });
      for (const f of item.folders ?? [])
        folderItems.push({
          folder_id: demoId(`folder:${spec.key}:${f}`),
          item_id: id,
          added_at: added,
        });
      for (const t of item.tags ?? [])
        itemTags.push({
          item_id: id,
          tag_id: demoId(`tag:${spec.key}:${t}`),
          added_at: added,
        });
    }
  }
  await upsert(db, 'libraries', libraries);
  await upsert(db, 'papers', own);
  await upsert(
    db,
    'library_folders',
    folders.filter((f) => !f.parent_id),
  );
  await upsert(
    db,
    'library_folders',
    folders.filter((f) => f.parent_id),
  );
  await upsert(db, 'library_tags', tags, {
    key: ['library_id', 'name_key'],
    keep: ['id'],
  });
  // A tag of the same name the owner made by hand is used in place of the seed's.
  const tagRows = await db.libraryTag.findMany({
    where: {
      library_id: { in: [...new Set(tags.map((t) => t.library_id as string))] },
    },
    select: { id: true, library_id: true, name_key: true },
  });
  const tagId = new Map(
    tags.map((t) => [
      t.id as string,
      tagRows.find(
        (x) => x.library_id === t.library_id && x.name_key === t.name_key,
      )?.id ?? (t.id as string),
    ]),
  );
  for (const row of itemTags)
    row.tag_id = tagId.get(row.tag_id as string) ?? row.tag_id;
  // A paper the library already holds under another item (saved by hand) is kept as it is, and the seed's item for it is left out.
  const present = new Set(
    (
      await db.libraryItem.findMany({
        where: {
          library_id: {
            in: [...new Set(items.map((i) => i.library_id as string))],
          },
          id: { notIn: items.map((i) => i.id as string) },
        },
        select: { library_id: true, paper_id: true },
      })
    ).map((x) => `${x.library_id}|${x.paper_id}`),
  );
  const written = items.filter(
    (i) => !present.has(`${i.library_id as string}|${i.paper_id as string}`),
  );
  await upsert(db, 'library_items', written);
  const ids = new Set(written.map((i) => i.id));
  await upsert(
    db,
    'library_folder_items',
    folderItems.filter((x) => ids.has(x.item_id)),
    { key: ['folder_id', 'item_id'] },
  );
  await upsert(
    db,
    'library_item_tags',
    itemTags.filter((x) => ids.has(x.item_id)),
    { key: ['item_id', 'tag_id'] },
  );

  const zotero = await seedZotero(db, world, itemIds, folderIds);
  log(
    `    ${LIBRARIES.length} libraries, ${written.length} papers saved, ${catalogue.length + own.length} catalogue rows${zotero ? ', one paper from Zotero' : ' (no CONNECTIONS_TOKEN_KEY, so no Zotero import)'}`,
  );
}

/** The tester's Zotero connection and what its last sync brought in: one collection as a folder and one book in it. */
async function seedZotero(
  db: PrismaClient,
  world: World,
  itemIds: Map<string, string>,
  folderIds: Map<string, string>,
): Promise<boolean> {
  const key = tokenKey(process.env.CONNECTIONS_TOKEN_KEY);
  if (!key) return false;
  // A Zotero account the tester connected by hand is theirs: the seed adds nothing to it.
  const existing = await db.connection.findUnique({
    where: { user_id_provider: { user_id: TESTER_ID, provider: 'zotero' } },
    select: { id: true },
  });
  if (existing && existing.id !== ZOTERO_CONNECTION) return false;
  const synced = new Date(world.now.getTime() - 9 * DAY);
  await upsert(
    db,
    'connections',
    [
      {
        id: ZOTERO_CONNECTION,
        user_id: TESTER_ID,
        provider: 'zotero',
        account_id: 'seed-razz',
        account_label: 'razz (seeded)',
        // Not a Zotero key: Zotero refuses it, so nothing is ever read with it.
        sealed_access: sealToken('unusable-seed-zotero-key', key),
        sealed_refresh: null,
        access_expires_at: null,
        refresh_expires_at: null,
        status: 'active',
        last_error: null,
        refreshed_at: null,
        sync_cursor: '42',
        sync_status: 'ready',
        sync_error: null,
        sync_summary: {
          added: 1,
          updated: 0,
          removed: 0,
          folders: 1,
          skipped: 0,
        },
        sync_claimed_at: null,
        synced_at: synced,
        created_at: new Date(synced.getTime() - 10 * 60_000),
        updated_at: synced,
      },
    ],
    { keep: ['sealed_access'] },
  );
  const connection = ZOTERO_CONNECTION;
  const records: Row[] = [];
  for (const spec of LIBRARIES)
    for (const f of spec.folders)
      if (f.zotero)
        records.push({
          id: demoId(`zotero:collection:${f.zotero}`),
          connection_id: connection,
          kind: 'collection',
          key: f.zotero,
          version: 41,
          folder_id: folderIds.get(`${spec.key}:${f.key}`) ?? null,
          item_id: null,
          parent_key: null,
          name: f.name,
          tags: null,
          collections: null,
          pdf_key: null,
          pdf_name: null,
          created_at: synced,
          updated_at: synced,
        });
  for (const spec of LIBRARIES)
    for (const item of spec.items)
      if (item.zotero)
        records.push({
          id: demoId(`zotero:item:${item.zotero.key}`),
          connection_id: connection,
          kind: 'item',
          key: item.zotero.key,
          version: 42,
          folder_id: null,
          item_id: itemIds.get(`${spec.key}:${item.ref}`) ?? null,
          parent_key: null,
          name: PAPERS[item.ref].title,
          tags: [],
          collections: [item.zotero.collection],
          pdf_key: null,
          pdf_name: null,
          created_at: synced,
          updated_at: synced,
        });
  await upsert(db, 'zotero_records', records, {
    key: ['connection_id', 'kind', 'key'],
    keep: ['id'],
  });
  return true;
}

/** The connection `--reset` removes (its records go with it); a Zotero connection the tester made by hand has another id and stays. */
export const ZOTERO_CONNECTION_ID = ZOTERO_CONNECTION;
