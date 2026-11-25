import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  buildStorageKey,
  StorageFolder,
} from '../../common/config/storage.config';
import {
  fetchPublicHttps,
  PublicFetchError,
} from '../../common/access/public-https-fetch';
import { PDFService } from '../pdf/pdf.service';
import { StorageService } from '../storage/storage.service';
import { MAX_UPLOAD_BYTES } from '../storage/dto/presigned-url.dto';
import { PlanLimitsService } from '../../common/plan-limits.service';
import { DoiMetadata } from './dto/fetch-doi.dto';

/** A DOI in a URL path: each part escaped, the slashes kept. The DTO has already refused `?`, `#`, spaces, and `.` or `..` parts. */
function doiPath(doi: string): string {
  return doi.split('/').map(encodeURIComponent).join('/');
}

interface CrossrefAuthor {
  given?: string;
  family?: string;
  name?: string;
}

interface CrossrefLink {
  URL?: string;
  'content-type'?: string;
}

interface CrossrefWork {
  title?: string[];
  author?: CrossrefAuthor[];
  published?: { 'date-parts'?: number[][] };
  abstract?: string;
  link?: CrossrefLink[];
  'container-title'?: string[];
}

interface UnpaywallWork {
  is_oa?: boolean;
  best_oa_location?: { url_for_pdf?: string | null } | null;
}

@Injectable()
export class DoiService {
  private readonly logger = new Logger(DoiService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly pdfService: PDFService,
    private readonly storageService: StorageService,
    /** The plan's largest file, and the month's count of files added (common/plan-limits.service.ts). */
    @Optional() private readonly plans?: PlanLimitsService,
  ) {}

  /**
   * Finds an open-access PDF for a DOI (Unpaywall first, then Crossref), downloads it through the public-address guard, and records it in a chat. Callers check the person may write in the chat.
   */
  async fetchDoiPDF(input: { doi: string; chatId: string; userId: string }) {
    const { doi, chatId, userId } = input;

    const metadata = await this.getDoiMetadata(doi);
    if (!metadata) {
      throw new NotFoundException(
        `No paper was found for the DOI ${doi}. Check the DOI and try again.`,
      );
    }

    const pdfUrl =
      (await this.getUnpaywallPdfUrl(doi)) || metadata.pdfUrl || null;
    if (!pdfUrl) {
      throw new NotFoundException(
        `There is no open-access PDF for ${doi}. You can read it at ${metadata.url}.`,
      );
    }

    const pdfBuffer = await this.downloadPDF(pdfUrl);
    // A fetched paper is a file added to the chat like an uploaded one: held to the plan's largest file before it is stored.
    await this.plans?.assertFileSize(userId, pdfBuffer.length);

    const sanitizedTitle = metadata.title
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase()
      .substring(0, 50);
    const fileName = `${sanitizedTitle}_${doi.replace(/\//g, '_')}.pdf`;
    const s3Key = buildStorageKey(this.storageService.getEnv(), {
      folder: StorageFolder.PDF,
      userId,
      fileName,
      chatId,
    });
    await this.storageService.uploadFile(s3Key, pdfBuffer, 'application/pdf');

    const pdf = await this.pdfService.createPDF({
      chatId,
      fileName,
      fileSize: pdfBuffer.length,
      s3Key,
      sourceType: 'doi',
      doi,
      uploadedBy: userId,
    });

    await this.plans
      ?.count(userId, 'files_uploaded', 1, null)
      .catch(() => undefined);
    this.logger.log(`Stored the paper for a DOI as PDF ${pdf.id}`);
    return pdf;
  }

  /** The contact address the scholarly indexes ask callers for: the named setting, else PAPERS_CONTACT_EMAIL, else none. Never a built-in address. */
  private contactEmail(setting?: string): string | null {
    const value =
      (setting ? this.configService.get<string>(setting) : '') ||
      this.configService.get<string>('PAPERS_CONTACT_EMAIL') ||
      '';
    return value.trim() || null;
  }

  /** Crossref's "polite" user agent carries a contact address when one is configured, and only then. */
  private politeUserAgent(): string {
    const email = this.contactEmail();
    return email ? `Axya/1.0 (mailto:${email})` : 'Axya/1.0';
  }

  /**
   * Get metadata from CrossRef API
   */
  async getDoiMetadata(doi: string): Promise<DoiMetadata | null> {
    try {
      const response = await axios.get<{ message: CrossrefWork }>(
        `https://api.crossref.org/works/${doiPath(doi)}`,
        {
          timeout: 10000,
          headers: { 'User-Agent': this.politeUserAgent() },
        },
      );

      const data = response.data.message;

      const authors = (data.author || []).map((author) => {
        if (author.given && author.family) {
          return `${author.given} ${author.family}`;
        }
        return author.name || 'Unknown';
      });

      let published = '';
      const dateParts = data.published?.['date-parts']?.[0];
      if (dateParts) {
        published = `${dateParts[0]}-${String(dateParts[1] || 1).padStart(2, '0')}-${String(dateParts[2] || 1).padStart(2, '0')}`;
      }

      const pdfLink = (data.link || []).find(
        (link) =>
          link['content-type'] === 'application/pdf' ||
          link['content-type'] === 'unspecified',
      );

      return {
        doi,
        title: data.title?.[0] || 'Untitled',
        authors,
        published,
        abstract: data.abstract,
        url: `https://doi.org/${doi}`,
        pdfUrl: pdfLink?.URL,
        journal: data['container-title']?.[0],
      };
    } catch (error) {
      this.logger.warn(
        `Crossref lookup failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return null;
    }
  }

  /**
   * Get PDF URL from Unpaywall (open access papers)
   */
  private async getUnpaywallPdfUrl(doi: string): Promise<string | null> {
    try {
      // Unpaywall asks every caller for a contact address. It comes from configuration only; without one the lookup is skipped rather than sending an address nobody chose.
      const email = this.contactEmail('UNPAYWALL_EMAIL');
      if (!email) {
        this.logger.warn(
          'Unpaywall lookup skipped: set UNPAYWALL_EMAIL or PAPERS_CONTACT_EMAIL.',
        );
        return null;
      }
      const response = await axios.get<UnpaywallWork>(
        `https://api.unpaywall.org/v2/${doiPath(doi)}`,
        {
          params: { email },
          timeout: 10000,
        },
      );

      const data = response.data;
      return (data.is_oa && data.best_oa_location?.url_for_pdf) || null;
    } catch (error) {
      this.logger.warn(
        `Unpaywall lookup failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return null;
    }
  }

  /**
   * Downloads the PDF from an address a third party gave us. Plain http links are tried over https, since only https is fetched.
   */
  private async downloadPDF(pdfUrl: string): Promise<Buffer> {
    const url = pdfUrl.replace(/^http:\/\//i, 'https://');
    let buffer: Buffer;
    try {
      const response = await fetchPublicHttps(url, {
        maxBytes: MAX_UPLOAD_BYTES,
        timeoutMs: 60_000,
        maxRedirects: 5,
        headers: {
          'User-Agent': 'Axya/1.0',
          Accept: 'application/pdf',
        },
      });
      buffer = response.buffer;
    } catch (error) {
      this.logger.warn(
        `PDF download refused or failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      // Publishers often refuse programs (403, or 401 behind a sign-in) while serving the same file to a person's browser.
      if (
        error instanceof PublicFetchError &&
        (error.status === 401 || error.status === 403)
      )
        throw new BadGatewayException(
          'The publisher would not send the PDF to Axya. Open the paper from its DOI link and upload the PDF yourself.',
        );
      throw new BadGatewayException(
        error instanceof PublicFetchError
          ? `The PDF could not be downloaded: ${error.message}`
          : 'The PDF could not be downloaded. Try again in a few minutes.',
      );
    }

    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new BadGatewayException(
        'The publisher sent a web page instead of a PDF. Open the paper from its DOI link and upload the PDF yourself.',
      );
    }
    return buffer;
  }
}
