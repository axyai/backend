/**
 * Reads a page the assistant found, for a passage a model can cite: through the guarded fetch only (https, public addresses, every redirect checked again, a size cap and a deadline), as `Axya/1.0`, after the site's robots file says it may (robots.ts; kept an hour per site), no sooner than a second after the last request to the same site (longer when the robots file asks for a crawl delay), and kept ten minutes so a page read for one question is not fetched again for the next. HTML becomes text through html-text.ts (no script runs, nothing embedded is fetched); a PDF goes to the server's PDF text reader (its first pages); plain text is kept as it is; anything else is skipped with the reason. Outside production with the development search source, its corpus addresses are answered from memory instead of the network.
 */
import { Injectable } from '@nestjs/common';
import {
  fetchPublicHttps,
  PublicFetchError,
  parsePublicHttpsUrl,
} from '../../common/access/public-https-fetch';
import { readPdfText } from '../../modules/pdf/pdf-text';
import { siteUrls } from '../../common/site';
import { htmlToText } from './html-text';
import {
  ALLOW_ALL,
  DISALLOW_ALL,
  parseRobots,
  robotsAllow,
  type Robots,
} from './robots';
import { TtlCache } from './ttl-cache';
import { corpusAnswer } from './web-local';
import { siteOf } from './passages';

export const READER_AGENT = 'Axya/1.0';
const HTML_BYTES = 3 * 1024 * 1024;
const PDF_BYTES = 20 * 1024 * 1024;
const ROBOTS_BYTES = 256 * 1024;
const PAGE_TIMEOUT_MS = 12_000;
const ROBOTS_TIMEOUT_MS = 6_000;
const PDF_PAGES = 12;
const PAGE_TTL_MS = 10 * 60_000;
const ROBOTS_TTL_MS = 60 * 60_000;
/** The least time between two requests to one site from this server. */
export const HOST_SPACING_MS = 1_000;

export interface ReadPage {
  ok: true;
  url: string;
  finalUrl: string;
  title: string;
  site: string;
  date: string | null;
  kind: 'html' | 'pdf' | 'text';
  text: string;
  /** A PDF of the work the page describes, when the page names one. */
  pdfUrl: string | null;
}

export type SkipReason =
  | 'robots'
  | 'too_large'
  | 'unreadable'
  | 'failed'
  | 'timeout'
  | 'blocked'
  | 'address';

export interface SkippedPage {
  ok: false;
  url: string;
  reason: SkipReason;
  /** A sentence for the person. */
  message: string;
}

export type PageResult = ReadPage | SkippedPage;

/** One download, as the guarded fetch answers it; replaced in tests. */
export type PageTransport = (
  url: string,
  options: {
    maxBytes: number;
    timeoutMs: number;
    headers: Record<string, string>;
  },
) => Promise<{ buffer: Buffer; contentType: string; finalUrl: string }>;

export const guardedTransport: PageTransport = (url, options) =>
  fetchPublicHttps(url, { ...options, maxRedirects: 4 });

/** The development corpus first, then the guarded fetch for anything else. */
export const corpusTransport =
  (next: PageTransport): PageTransport =>
  async (url, options) => {
    const answer = corpusAnswer(url);
    if (!answer) return next(url, options);
    if (answer.status < 200 || answer.status >= 300)
      throw new PublicFetchError(
        `The server answered with status ${answer.status}.`,
        answer.status,
      );
    return {
      buffer: Buffer.from(answer.body, 'utf8'),
      contentType: answer.contentType,
      finalUrl: url,
    };
  };

const skip = (
  url: string,
  reason: SkipReason,
  message: string,
): SkippedPage => ({ ok: false, url, reason, message });

@Injectable()
export class PageReader {
  private readonly pages = new TtlCache<PageResult>(200);
  private readonly robots = new TtlCache<Robots>(500);
  private readonly hosts = new Map<
    string,
    { next: number; queue: Promise<void> }
  >();
  /** How bytes are fetched; replaced in tests and, with the development source, by `corpusTransport`. */
  transport: PageTransport = guardedTransport;
  /** Reads a PDF's text; replaced in tests. */
  readPdf = (bytes: Buffer) =>
    readPdfText(bytes, {
      maxPages: PDF_PAGES,
      partial: true,
      timeoutMs: 60_000,
    });
  /** The least time between requests to one site; shortened in tests. */
  spacingMs = HOST_SPACING_MS;
  /** The clock, replaced in tests. */
  now: () => number = Date.now;

  private headers(accept: string): Record<string, string> {
    let site = 'https://axya.org';
    try {
      site = siteUrls().frontend;
    } catch {
      // The default address stands.
    }
    return { 'User-Agent': `${READER_AGENT} (+${site})`, Accept: accept };
  }

  /** Waits for this site's turn: requests to one site go one at a time, at least `spacingMs` (or the robots file's crawl delay) apart. */
  private async turn(host: string, delayMs = 0): Promise<() => void> {
    const entry = this.hosts.get(host) ?? { next: 0, queue: Promise.resolve() };
    this.hosts.set(host, entry);
    let release!: () => void;
    const mine = new Promise<void>((done) => (release = done));
    const before = entry.queue;
    entry.queue = before.then(() => mine);
    await before;
    const wait = entry.next - this.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    return () => {
      entry.next = this.now() + Math.max(this.spacingMs, delayMs);
      release();
      if (this.hosts.size > 2_000)
        for (const [name, value] of this.hosts)
          if (value.next < this.now()) this.hosts.delete(name);
    };
  }

  /** The robots file of a site, read once an hour. */
  async robotsFor(origin: string): Promise<Robots> {
    const cached = this.robots.get(origin);
    if (cached) return cached;
    const host = new URL(origin).hostname;
    const done = await this.turn(host);
    let robots: Robots;
    try {
      const answer = await this.transport(`${origin}/robots.txt`, {
        maxBytes: ROBOTS_BYTES,
        timeoutMs: ROBOTS_TIMEOUT_MS,
        headers: this.headers('text/plain'),
      });
      robots = parseRobots(answer.buffer.toString('utf8'));
    } catch (error) {
      const status =
        error instanceof PublicFetchError ? error.status : undefined;
      // Missing (4xx) allows everything; unreachable (5xx, refused, timed out, too large) disallows everything.
      robots =
        status && status >= 400 && status < 500 ? ALLOW_ALL : DISALLOW_ALL;
    } finally {
      done();
    }
    this.robots.set(origin, robots, ROBOTS_TTL_MS);
    return robots;
  }

  /** Reads one address, or says why it was not read. Never throws. */
  async read(address: string): Promise<PageResult> {
    let url: URL;
    try {
      url = parsePublicHttpsUrl(address);
    } catch (error) {
      return skip(
        address,
        'address',
        /https/i.test(error instanceof Error ? error.message : '')
          ? 'Not an https address.'
          : 'The address is not one Axya reads.',
      );
    }
    url.hash = '';
    const key = url.toString();
    const cached = this.pages.get(key);
    if (cached) return cached;
    const result = await this.fetchAndRead(url);
    // A failure is kept a short while only, so trying again soon really tries again.
    this.pages.set(key, result, result.ok ? PAGE_TTL_MS : 60_000);
    return result;
  }

  private async fetchAndRead(url: URL): Promise<PageResult> {
    const address = url.toString();
    const robots = await this.robotsFor(url.origin);
    if (!robotsAllow(robots, `${url.pathname}${url.search}`))
      return skip(
        address,
        'robots',
        robots.rules === null
          ? 'The site’s robots file could not be read.'
          : 'Blocked by the site’s robots file.',
      );
    const done = await this.turn(
      url.hostname,
      (robots.delaySeconds ?? 0) * 1000,
    );
    let answer: { buffer: Buffer; contentType: string; finalUrl: string };
    try {
      answer = await this.transport(address, {
        maxBytes: PDF_BYTES,
        timeoutMs: PAGE_TIMEOUT_MS,
        headers: this.headers(
          'text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8',
        ),
      });
    } catch (error) {
      if (error instanceof PublicFetchError) {
        if (/larger than the limit/i.test(error.message))
          return skip(address, 'too_large', 'Larger than Axya reads.');
        if (/too long/i.test(error.message))
          return skip(address, 'timeout', 'Took too long to load.');
        if (/private network/i.test(error.message))
          return skip(address, 'blocked', error.message);
        return skip(
          address,
          'failed',
          error.status ? `The site answered ${error.status}.` : error.message,
        );
      }
      return skip(address, 'failed', 'Could not be loaded.');
    } finally {
      done();
    }
    // A redirect to another site is read only when that site's robots file allows it too.
    const final = new URL(answer.finalUrl);
    if (
      final.origin !== url.origin &&
      !robotsAllow(
        await this.robotsFor(final.origin),
        `${final.pathname}${final.search}`,
      )
    )
      return skip(
        address,
        'robots',
        'Redirected to a site whose robots file blocks it.',
      );
    const type = answer.contentType.toLowerCase();
    const isPdf =
      type.includes('application/pdf') ||
      answer.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    if (isPdf) {
      try {
        const pdf = await this.readPdf(answer.buffer);
        const text = pdf.pages
          .map((page) => page.text.trim())
          .filter(Boolean)
          .join('\n\n');
        if (!text.trim())
          return skip(address, 'unreadable', 'The PDF has no readable text.');
        return {
          ok: true,
          url: address,
          finalUrl: answer.finalUrl,
          title:
            pdf.document?.title ??
            decodeURIComponent(
              final.pathname.split('/').pop() || final.hostname,
            ),
          site: siteOf(answer.finalUrl),
          date: null,
          kind: 'pdf',
          text,
          pdfUrl: answer.finalUrl,
        };
      } catch (error) {
        return skip(
          address,
          'unreadable',
          error instanceof Error ? error.message : 'The PDF could not be read.',
        );
      }
    }
    if (answer.buffer.length > HTML_BYTES)
      return skip(address, 'too_large', 'Larger than Axya reads.');
    const body = answer.buffer.toString('utf8');
    if (type.startsWith('text/plain')) {
      const text = body.replace(/\r\n?/g, '\n').trim();
      if (!text) return skip(address, 'unreadable', 'No text.');
      return {
        ok: true,
        url: address,
        finalUrl: answer.finalUrl,
        title: final.pathname.split('/').pop() || final.hostname,
        site: siteOf(answer.finalUrl),
        date: null,
        kind: 'text',
        text: text.slice(0, 200_000),
        pdfUrl: null,
      };
    }
    if (type && !type.includes('html') && !type.includes('xml'))
      return skip(address, 'unreadable', 'Not a page Axya reads.');
    const page = htmlToText(body);
    if (page.text.replace(/\s+/g, '').length < 40)
      return skip(address, 'unreadable', 'No readable text.');
    return {
      ok: true,
      url: address,
      finalUrl: answer.finalUrl,
      title: page.title ?? siteOf(answer.finalUrl),
      site: page.siteName ?? siteOf(answer.finalUrl),
      date: page.date,
      kind: 'html',
      text: page.text,
      pdfUrl: page.pdfUrl,
    };
  }

  clearCache() {
    this.pages.clear();
    this.robots.clear();
  }
}
