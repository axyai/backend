/**
 * The one place the backend asks the AI service to read scanned pages: a range of a PDF's pages, each read optically, answered as Markdown with mathematics as TeX (server/src/api/document_routes.py). The request is signed with the internal signature and carries a one-hour address the service reads the file from, never the file itself. Neither the address nor a page's words are logged: only statuses and timings.
 *
 * Outside production, with no AI service to ask (no PYTHON_SERVER_URL or INTERNAL_API_SECRET set, the service not running, or the service without an extraction key), the pages come from the test extractor and the answer says so (`reader: "test"`); the file never leaves a development machine unless PYTHON_SERVER_URL points somewhere. In production the test extractor is never reached: a service that cannot answer fails the pages, which are retried and then reported. The same gate as the test transcriber (modules/recordings/media-client.service.ts).
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { signedJson } from '../../common/internal-hmac';
import { siteUrls } from '../../common/site';
import { TEST_EXTRACTOR, testPages } from './test-extractor';

export const PAGES_PATH = '/api/v1/documents/pages';

/** Why a request did not give pages. `unavailable`: the service is not running or not set up for this; `unreadable`: it could not open the file; `busy`: it or its provider is over a rate limit; `failed`: anything else. */
export type OpticalFailure = 'unavailable' | 'unreadable' | 'busy' | 'failed';

export class OpticalError extends Error {
  constructor(
    readonly failure: OpticalFailure,
    /** The service's own code when it sent one (`extraction_unconfigured`, `document_tools_missing`). */
    readonly code: string | null = null,
  ) {
    super(failure);
    this.name = 'OpticalError';
  }
}

export interface OpticalPages {
  pages: Array<{ page: number; text: string }>;
  /** How many pages the service found in the file, when it said. */
  totalPages: number | null;
  reader: 'service' | typeof TEST_EXTRACTOR;
}

@Injectable()
export class OpticalClient {
  private readonly logger = new Logger(OpticalClient.name);
  /** How long the test extractor takes for one request, so the reader's progress can be seen; nothing in a test run. */
  testDelayMs = process.env.NODE_ENV === 'test' ? 0 : 1_200;

  constructor(private readonly config: ConfigService) {}

  get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Whether there is an AI service to ask. A development machine reaches one only when it is told where one is, so a file is never sent to the production service from there. */
  get reachable(): boolean {
    return (
      Boolean(this.config.get<string>('INTERNAL_API_SECRET')) &&
      (this.production || Boolean(this.config.get('PYTHON_SERVER_URL')))
    );
  }

  private async ask(
    url: string,
    first: number,
    last: number,
  ): Promise<OpticalPages> {
    const secret = this.config.get<string>('INTERNAL_API_SECRET') || '';
    const started = Date.now();
    try {
      // The body is signed with the request (common/internal-hmac.ts), so it is sent as the exact string signed.
      const signed = signedJson(secret, PAGES_PATH, { url, first, last });
      const response = await axios.post<Record<string, unknown>>(
        `${siteUrls().ai}${PAGES_PATH}`,
        signed.data,
        {
          headers: signed.headers,
          // A page can take a minute or two at the provider, and a request reads a few.
          timeout: 15 * 60_000,
          maxContentLength: 32 * 1024 * 1024,
        },
      );
      const data = response.data ?? {};
      const pages: OpticalPages['pages'] = [];
      for (const entry of Array.isArray(data.pages) ? data.pages : []) {
        if (!entry || typeof entry !== 'object') continue;
        const { page, text } = entry as { page?: unknown; text?: unknown };
        if (
          typeof page === 'number' &&
          Number.isInteger(page) &&
          page >= first &&
          page <= last &&
          typeof text === 'string'
        )
          pages.push({ page, text });
      }
      return {
        pages,
        totalPages:
          typeof data.total_pages === 'number' && data.total_pages > 0
            ? Math.floor(data.total_pages)
            : null,
        reader: 'service',
      };
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      const body = axios.isAxiosError(error)
        ? (error.response?.data as { code?: unknown } | undefined)
        : undefined;
      const code = typeof body?.code === 'string' ? body.code : null;
      // The status and the socket code only: an error's message can carry the address the file is read from.
      this.logger.warn(
        `The AI service did not answer ${PAGES_PATH} (status ${status ?? 'none'}, ${(axios.isAxiosError(error) ? error.code : null) ?? 'no code'}, ${Date.now() - started} ms)`,
      );
      if (status === 503 || status === undefined)
        throw new OpticalError('unavailable', code);
      if (status === 400 || status === 413 || status === 415)
        throw new OpticalError('unreadable', code);
      if (status === 429) throw new OpticalError('busy', code);
      throw new OpticalError('failed', code);
    }
  }

  /** The words of the pages from `first` to `last`. Outside production, a service that is not there or has no extraction key hands over to the test extractor; in production that is a failure of these pages. */
  async read(
    url: () => Promise<string>,
    first: number,
    last: number,
  ): Promise<OpticalPages> {
    if (this.reachable) {
      try {
        return await this.ask(await url(), first, last);
      } catch (error) {
        const unavailable =
          error instanceof OpticalError && error.failure === 'unavailable';
        if (!unavailable || this.production) throw error;
      }
    }
    if (this.production) throw new OpticalError('unavailable');
    if (this.testDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.testDelayMs));
    return {
      pages: testPages(first, last, this.production),
      totalPages: null,
      reader: TEST_EXTRACTOR,
    };
  }
}
