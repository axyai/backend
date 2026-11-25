import type { PaperIdentifier } from '../identifiers';
import { cleanDoi, cleanPmid, familyKey } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { parseJson, SourceLimiter, type SourceFetcher } from '../source-http';
import { cleanTitle, decodeEntities, plainText, yearOf } from '../text';
import { PaperSource, queryString, type PapersConfig } from './source';

interface ESearch {
  esearchresult?: { count?: string; idlist?: string[]; ERROR?: string };
}

export interface ESummaryDoc {
  uid?: string;
  title?: string;
  pubdate?: string;
  source?: string;
  fulljournalname?: string;
  authors?: { name?: string; authtype?: string }[];
  articleids?: { idtype?: string; value?: string }[];
  error?: string;
}

interface ESummary {
  result?: { uids?: string[] } & Record<
    string,
    ESummaryDoc | string[] | undefined
  >;
}

const BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';

/** PubMed writes people as "Noether E" or "Belfaqih IH": the family name, then initials. Shown as "E. Noether" and "I. H. Belfaqih", like the other indexes' given-name-first order. */
export function pubmedName(name: string): { display: string; family: string } {
  const match = /^(.+?)\s+([A-Z]{1,4})$/.exec(name.trim());
  if (!match) return { display: name.trim(), family: name.trim() };
  const initials = match[2]
    .split('')
    .map((letter) => `${letter}.`)
    .join(' ');
  return { display: `${initials} ${match[1]}`, family: match[1] };
}

export function parseESummaryDoc(
  doc: ESummaryDoc,
  rank: number,
): SourceRecord | null {
  const pmid = cleanPmid(doc.uid);
  const title = cleanTitle(doc.title);
  if (!pmid || !title || doc.error) return null;
  const people = (doc.authors ?? []).filter((author) => author.name);
  const names = people.map((author) =>
    author.authtype === 'CollectiveName'
      ? { display: author.name!.trim(), family: author.name!.trim() }
      : pubmedName(author.name!),
  );
  const ids = doc.articleids ?? [];
  const doi = cleanDoi(ids.find((entry) => entry.idtype === 'doi')?.value);
  const pmc = ids.find((entry) => entry.idtype === 'pmc')?.value ?? null;
  return {
    source: 'pubmed',
    sourceId: pmid,
    rank,
    title,
    authors: names.map((name) => name.display),
    firstFamily: familyKey(names[0]?.family ?? null),
    year: yearOf(doc.pubdate?.slice(0, 4)),
    venue: plainText(doc.fulljournalname) ?? plainText(doc.source),
    abstract: null,
    doi,
    arxivId: null,
    pmid,
    citationCount: null,
    // An article in PubMed Central is free to read there.
    isOpen: Boolean(pmc),
    pdfUrl: null,
    url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
  };
}

export function parseESearch(body: string): {
  ids: string[];
  total: number | null;
} {
  const data = parseJson<ESearch>(body).esearchresult;
  const ids = (data?.idlist ?? [])
    .map((id) => cleanPmid(id))
    .filter((id): id is string => Boolean(id));
  const total = data?.count ? parseInt(data.count, 10) : NaN;
  return { ids, total: Number.isFinite(total) ? total : null };
}

export function parseESummary(body: string, order: string[]): SourceRecord[] {
  const result = parseJson<ESummary>(body).result ?? {};
  const records: SourceRecord[] = [];
  for (const id of order) {
    const doc = result[id];
    if (!doc || Array.isArray(doc)) continue;
    const record = parseESummaryDoc(doc, records.length);
    if (record) records.push(record);
  }
  return records;
}

/** The abstracts in an EFetch answer (`db=pubmed&retmode=xml`, a PubmedArticleSet), by PMID. A structured abstract's parts (Background, Methods, and the rest, each an AbstractText with a Label) are kept as paragraphs that start with their label; the copyright line is left out, and so are the other abstracts some records carry (OtherAbstract, often a translation). An article's own PMID is the first in its MedlineCitation; references and corrections carry other PMIDs further on. */
export function parseEFetchAbstracts(xml: string): Map<string, string> {
  const abstracts = new Map<string, string>();
  for (const article of xml.match(
    /<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g,
  ) ?? []) {
    const citation =
      /<MedlineCitation\b[^>]*>([\s\S]*?)<\/MedlineCitation>/.exec(
        article,
      )?.[1];
    const pmid = cleanPmid(
      /<PMID\b[^>]*>\s*(\d+)\s*<\/PMID>/.exec(citation ?? '')?.[1],
    );
    const body = /<Abstract>([\s\S]*?)<\/Abstract>/.exec(citation ?? '')?.[1];
    if (!pmid || !body) continue;
    const parts: string[] = [];
    for (const match of body.matchAll(
      /<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/g,
    )) {
      // Inline markup (italics, super- and subscripts) is part of a word, so it goes without leaving a space.
      const text = plainText(
        match[2].replace(/<\/?(?:i|b|u|sup|sub)\b[^>]*>/gi, ''),
      );
      if (!text) continue;
      const label = /\bLabel="([^"]*)"/.exec(match[1])?.[1];
      const name = label ? decodeEntities(label).trim() : '';
      // PubMed writes labels in capitals ("BACKGROUND"); shown in sentence case.
      const shown =
        name && name === name.toUpperCase()
          ? name.charAt(0) + name.slice(1).toLowerCase()
          : name;
      parts.push(
        shown && !/^unlabelled$/i.test(shown) ? `${shown}: ${text}` : text,
      );
    }
    if (parts.length) abstracts.set(pmid, parts.join('\n\n'));
  }
  return abstracts;
}

/** PubMed through NCBI's E-utilities: ESearch for the ids, ESummary for the records, then EFetch (PubMed XML) for their abstracts. An EFetch that fails or runs out of time leaves the records without abstracts rather than failing the search. Three requests a second without a key, ten with NCBI_API_KEY. `tool` names the program, and `email` is sent only from PAPERS_CONTACT_EMAIL. */
export class PubmedSource extends PaperSource {
  readonly id = 'pubmed' as const;
  readonly timeoutMs = 9_000;
  protected readonly limiter: SourceLimiter;

  constructor(config: PapersConfig, fetcher: SourceFetcher) {
    super(config, fetcher);
    this.limiter = config.ncbiKey
      ? new SourceLimiter(110, 3)
      : new SourceLimiter(350, 1);
  }

  private etiquette() {
    return {
      tool: 'Axya',
      email: this.config.contactEmail,
      api_key: this.config.ncbiKey,
    };
  }

  private async summaries(
    ids: string[],
    deadline: number,
  ): Promise<SourceRecord[]> {
    if (ids.length === 0) return [];
    const url = `${BASE}/esummary.fcgi?${queryString({ db: 'pubmed', id: ids.join(','), retmode: 'json', ...this.etiquette() })}`;
    const records = parseESummary(await this.get(url, deadline), ids);
    const abstracts = await this.abstracts(
      records.map((record) => record.sourceId),
      deadline,
    );
    return records.map((record) => ({
      ...record,
      abstract: abstracts.get(record.sourceId) ?? record.abstract,
    }));
  }

  /** The abstracts of these PMIDs in one EFetch (a page of results is at most a few dozen ids, well inside a GET). Empty when it fails, so the records still show. */
  private async abstracts(
    ids: string[],
    deadline: number,
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const url = `${BASE}/efetch.fcgi?${queryString({ db: 'pubmed', id: ids.join(','), retmode: 'xml', ...this.etiquette() })}`;
    try {
      return parseEFetchAbstracts(
        await this.get(url, deadline, {
          ...this.headers(),
          Accept: 'application/xml',
        }),
      );
    } catch {
      return new Map();
    }
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    const deadline = this.deadline();
    const term = input.openAccess
      ? `(${input.query}) AND free full text[sb]`
      : input.query;
    const dated = input.yearFrom || input.yearTo;
    const url = `${BASE}/esearch.fcgi?${queryString({
      db: 'pubmed',
      term,
      retstart: (input.page - 1) * input.perPage,
      retmax: input.perPage,
      retmode: 'json',
      sort: input.sort === 'recent' ? 'pub date' : 'relevance',
      datetype: dated ? 'pdat' : null,
      mindate: dated ? (input.yearFrom ?? 1800) : null,
      maxdate: dated ? (input.yearTo ?? new Date().getUTCFullYear() + 1) : null,
      ...this.etiquette(),
    })}`;
    const found = parseESearch(await this.get(url, deadline));
    return {
      records: await this.summaries(found.ids, deadline),
      total: found.total,
    };
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    if (id.kind === 'pmid') return this.summaries([id.value], this.deadline());
    if (id.kind !== 'doi') return [];
    const deadline = this.deadline();
    const url = `${BASE}/esearch.fcgi?${queryString({ db: 'pubmed', term: `${id.value}[doi]`, retmax: 1, retmode: 'json', ...this.etiquette() })}`;
    return this.summaries(
      parseESearch(await this.get(url, deadline)).ids,
      deadline,
    );
  }
}
