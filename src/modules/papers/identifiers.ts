import { ARXIV_ID } from '../arxiv/dto/fetch-arxiv.dto';
import { DOI } from '../doi/dto/fetch-doi.dto';

export type PaperIdentifier =
  | { kind: 'doi'; value: string }
  | { kind: 'arxiv'; value: string }
  | { kind: 'pmid'; value: string };

/** arXiv's DataCite DOIs (10.48550/arXiv.2401.01234) name the preprint, so they are read as arXiv ids rather than a publisher's DOI. */
const ARXIV_DOI = /^10\.48550\/arxiv\.(.+)$/i;

/** A DOI as the indexes print it (bare, `doi:`, or a doi.org address), in the case it was given (DOIs are case-insensitive, so matching lowercases them); null when it is not a DOI or is arXiv's own. */
export function cleanDoi(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  value = value.replace(/^doi:\s*/i, '');
  try {
    value = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!DOI.test(value) || ARXIV_DOI.test(value)) return null;
  return value;
}

/** An arXiv id without its version (2401.01234v2 becomes 2401.01234; hep-th/9901001v1 becomes hep-th/9901001), or null. */
export function cleanArxivId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  const fromDoi = ARXIV_DOI.exec(
    value.replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''),
  );
  if (fromDoi) value = fromDoi[1];
  value = value.replace(/^arxiv:\s*/i, '');
  if (!ARXIV_ID.test(value)) return null;
  return value.replace(/v\d+$/i, '').toLowerCase();
}

export function cleanPmid(
  raw: string | number | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const value = String(raw)
    .trim()
    .replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//i, '')
    .replace(/\/$/, '');
  return /^\d{1,9}$/.test(value) ? value.replace(/^0+(?=\d)/, '') : null;
}

/**
 * Reads what a person pasted: a DOI, an arXiv id (new style 2401.01234, old style hep-th/9901001, with or without `arXiv:` or a version), a PubMed id (`PMID: 12345` or digits alone), or an address on doi.org, arxiv.org, or PubMed. Anything else is null, so the caller can search for it as words.
 */
export function parseIdentifier(input: string): PaperIdentifier | null {
  const text = input.trim();
  if (!text || text.length > 400) return null;

  let url: URL | null = null;
  if (
    /^https?:\/\//i.test(text) ||
    /^(dx\.)?doi\.org\/|^(www\.)?arxiv\.org\/|^pubmed\.ncbi/i.test(text)
  ) {
    try {
      url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return null;
    }
  }

  if (url) {
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = decodeURIComponent(url.pathname);
    if (host === 'doi.org' || host === 'dx.doi.org') {
      const doi = cleanDoi(path.replace(/^\//, ''));
      if (doi) return { kind: 'doi', value: doi.toLowerCase() };
      const arxiv = cleanArxivId(path.replace(/^\//, ''));
      return arxiv ? { kind: 'arxiv', value: arxiv } : null;
    }
    if (host === 'arxiv.org' || host === 'export.arxiv.org') {
      const match = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/i.exec(path);
      const arxiv = match ? cleanArxivId(match[1]) : null;
      return arxiv ? { kind: 'arxiv', value: arxiv } : null;
    }
    if (host === 'pubmed.ncbi.nlm.nih.gov') {
      const pmid = cleanPmid(path.replace(/^\//, ''));
      return pmid ? { kind: 'pmid', value: pmid } : null;
    }
    if (host === 'ncbi.nlm.nih.gov') {
      const match = /^\/pubmed\/(\d+)\/?$/i.exec(path);
      return match ? { kind: 'pmid', value: cleanPmid(match[1])! } : null;
    }
    return null;
  }

  const pmidLabel = /^pmid\s*:?\s*(\d{1,9})$/i.exec(text);
  if (pmidLabel) return { kind: 'pmid', value: cleanPmid(pmidLabel[1])! };

  if (/^doi:\s*/i.test(text) || /^10\.\d{4,9}/.test(text)) {
    const arxiv = cleanArxivId(text.replace(/^doi:\s*/i, ''));
    if (arxiv) return { kind: 'arxiv', value: arxiv };
    const doi = cleanDoi(text);
    return doi ? { kind: 'doi', value: doi.toLowerCase() } : null;
  }

  const arxiv = cleanArxivId(text);
  if (arxiv) return { kind: 'arxiv', value: arxiv };

  // Digits alone are a PubMed id; a year typed as a search (four digits) is not.
  if (/^\d{5,9}$/.test(text)) return { kind: 'pmid', value: cleanPmid(text)! };

  return null;
}

export function identifierKey(id: PaperIdentifier): string {
  return `${id.kind}:${id.value}`;
}

/** A title reduced for matching: accents and case dropped, TeX and markup removed, punctuation and spacing collapsed. */
export function titleKey(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\\[a-z]+/gi, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A family name reduced the same way, for matching the first author. */
export function familyKey(name: string | null | undefined): string | null {
  if (!name) return null;
  const key = titleKey(name).replace(/\s+/g, '');
  return key || null;
}
