import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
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
import { SearchArxivDto, ArxivSearchResult } from './dto/fetch-arxiv.dto';

@Injectable()
export class ArxivService {
  private readonly logger = new Logger(ArxivService.name);

  constructor(
    private readonly pdfService: PDFService,
    private readonly storageService: StorageService,
    /** The plan's largest file, and the month's count of files added (common/plan-limits.service.ts). */
    @Optional() private readonly plans?: PlanLimitsService,
  ) {}

  /**
   * Downloads a paper from arXiv and records it in a chat. Callers check the person may write in the chat and that the id has the shape of an arXiv id.
   */
  async fetchArxivPDF(input: {
    arxivId: string;
    chatId: string;
    userId: string;
  }) {
    const { arxivId, chatId, userId } = input;

    let buffer: Buffer;
    try {
      // arXiv redirects some ids; the guarded fetch follows each hop only to public https addresses and stops at 50 MB.
      const response = await fetchPublicHttps(
        `https://arxiv.org/pdf/${arxivId}.pdf`,
        {
          maxBytes: MAX_UPLOAD_BYTES,
          timeoutMs: 30_000,
          headers: { 'User-Agent': 'Axya/1.0', Accept: 'application/pdf' },
        },
      );
      buffer = response.buffer;
    } catch (error) {
      if (error instanceof PublicFetchError && error.status === 404) {
        throw new NotFoundException(
          `arXiv has no paper with the id ${arxivId}. Check the id and try again.`,
        );
      }
      this.logger.warn(
        `arXiv download failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      throw new BadGatewayException(
        'arXiv could not be reached, or did not send the paper. Try again in a few minutes.',
      );
    }

    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new NotFoundException(
        `arXiv did not return a PDF for ${arxivId}. The paper may not have a PDF yet.`,
      );
    }

    // A fetched paper is a file added to the chat like an uploaded one: held to the plan's largest file before it is stored.
    await this.plans?.assertFileSize(userId, buffer.length);

    const fileName = `arxiv_${arxivId.replace(/\//g, '_')}.pdf`;
    const s3Key = buildStorageKey(this.storageService.getEnv(), {
      folder: StorageFolder.PDF,
      userId,
      fileName,
      chatId,
    });
    await this.storageService.uploadFile(s3Key, buffer, 'application/pdf');

    const pdf = await this.pdfService.createPDF({
      chatId,
      fileName,
      fileSize: buffer.length,
      s3Key,
      sourceType: 'arxiv',
      arxivId,
      uploadedBy: userId,
    });

    await this.plans
      ?.count(userId, 'files_uploaded', 1, null)
      .catch(() => undefined);
    this.logger.log(`Stored arXiv paper ${arxivId} as PDF ${pdf.id}`);
    return pdf;
  }

  /**
   * Search arXiv for papers
   */
  async searchArxiv(dto: SearchArxivDto): Promise<ArxivSearchResult[]> {
    const { query, maxResults = 5 } = dto;

    try {
      const apiUrl = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${maxResults}`;

      const response = await axios.get(apiUrl, {
        timeout: 10000,
        headers: {
          'User-Agent': 'Axya/1.0',
        },
      });

      // Parse XML response
      const results = this.parseArxivXML(response.data);

      this.logger.log(`arXiv search returned ${results.length} results`);
      return results;
    } catch (error) {
      this.logger.error(
        `arXiv search failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      throw new BadGatewayException(
        'arXiv search is not answering right now. Try again in a few minutes.',
      );
    }
  }

  /**
   * Parse arXiv API XML response
   */
  private parseArxivXML(xml: string): ArxivSearchResult[] {
    const results: ArxivSearchResult[] = [];

    // Simple XML parsing (in production, use a proper XML parser like xml2js)
    const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
    const entries = xml.match(entryRegex) || [];

    for (const entry of entries) {
      try {
        const idMatch = entry.match(/<id>(.*?)<\/id>/);
        const titleMatch = entry.match(/<title>(.*?)<\/title>/);
        const summaryMatch = entry.match(/<summary>([\s\S]*?)<\/summary>/);
        const publishedMatch = entry.match(/<published>(.*?)<\/published>/);

        if (!idMatch || !titleMatch) continue;

        const fullId = idMatch[1];
        const arxivId = fullId.split('/abs/')[1] || fullId;

        // Extract authors
        const authorMatches =
          entry.match(
            /<author>[\s\S]*?<name>(.*?)<\/name>[\s\S]*?<\/author>/g,
          ) || [];
        const authors = authorMatches
          .map((author) => {
            const nameMatch = author.match(/<name>(.*?)<\/name>/);
            return nameMatch ? nameMatch[1].trim() : '';
          })
          .filter(Boolean);

        results.push({
          id: arxivId,
          title: titleMatch[1].trim().replace(/\s+/g, ' '),
          summary: summaryMatch
            ? summaryMatch[1].trim().replace(/\s+/g, ' ')
            : '',
          authors,
          published: publishedMatch ? publishedMatch[1] : '',
          pdfUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
        });
      } catch (error) {
        this.logger.warn(`Failed to parse arXiv entry: ${error.message}`);
      }
    }

    return results;
  }
}
