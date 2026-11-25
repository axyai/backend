/**
 * The text of a chat's papers, put in front of the model whole, for the old `POST /ai/chat` route only: up to three of the chat's active PDFs, each read from its cached text in the database, else its page-by-page OCR file in storage, else a live extraction as a last resort. The streamed chat no longer uses this: it offers retrieved passages as [Source n] (retrieval.ts, retrieval-store.ts, and sources.ts).
 */
import type { Logger } from '@nestjs/common';
import type { PDFService } from '../modules/pdf/pdf.service';

export type PdfReader = Pick<
  PDFService,
  'getPDFsForChat' | 'getParsedMarkdown' | 'extractPDFText'
>;

export interface PdfContext {
  /** The rules for answering from the papers, sent as instructions. */
  instructions: string;
  /** Source labels to file names and pages, sent as instructions; null when there are none. */
  citationMetadataJson: string | null;
  /** The papers' text, page-marked, sent as the person's first message. */
  context: string;
  citationCount: number;
  /** How many PDFs were read, and how many the chat has. */
  used: number;
  total: number;
}

/** At most this many of a chat's PDFs are read into the context. */
export const MAX_CONTEXT_PDFS = 3;

const INSTRUCTIONS = `SYSTEM DIRECTIVE:
You are provided with the full OCR-extracted content of the user's research PDFs, organized by page. Follow these rules:
1. Answer the user's latest question using the supplied PDF content. You may use your own knowledge to supplement, but always prioritize the PDF content and cite it.
2. Cite page references inline using the format [Source N] where N corresponds to the source labels in the context.
3. When citing multiple sources, use separate brackets: [Source 1] [Source 3] — never combine inside one bracket.
4. After the answer, add a "## References" section listing each cited source as "- [Source N] <fileName> (Page <pageNumber>) — <brief excerpt>".
5. Format ALL mathematical expressions using LaTeX:
   - Inline math: $x^2 + y^2 = z^2$
   - Display math: $$\\int_0^\\infty e^{-x} dx$$
   - NEVER use plain text for math notation. Always use proper LaTeX.
   - Preserve the exact mathematical notation from the source material.
6. Preserve any special notation, symbols, or domain-specific terminology exactly as it appears in the source.
Respond in Markdown.`;

/** The chat's papers as context, or null when none of them has any text. Errors reading one paper skip that paper; an error listing them is the caller's to catch. */
export async function buildPdfContext(
  pdfService: PdfReader,
  chatId: string,
  logger: Logger,
): Promise<PdfContext | null> {
  const pdfs = await pdfService.getPDFsForChat(chatId);
  const maxPdfs = Math.min(MAX_CONTEXT_PDFS, pdfs.length);

  const contextParts: string[] = [];
  const citationMetadata: Record<
    string,
    { fileName: string; pageNumber: string; text: string }
  > = {};
  let citationIndex = 1;

  for (let i = 0; i < maxPdfs; i++) {
    const pdf = pdfs[i];
    let pageTexts: Array<{ pageNumber: number; content: string }> = [];

    // 1) The cached text in the database, the fastest, as one block.
    if (pdf.parsed_content && pdf.parsed_content.trim().length > 0) {
      logger.log(
        `Using cached parsed_content from DB for PDF: ${pdf.file_name}`,
      );
      pageTexts = [{ pageNumber: 1, content: pdf.parsed_content }];
    } else {
      // 2) The page-by-page OCR file in storage.
      try {
        const axdoc = (await pdfService.getParsedMarkdown(pdf.id)) as {
          pages?: Array<{ pageNumber: number; markdown: string }>;
        } | null;
        if (axdoc?.pages?.length) {
          logger.log(
            `Using cached axdoc.json from S3 for PDF: ${pdf.file_name} (${axdoc.pages.length} pages)`,
          );
          pageTexts = axdoc.pages.map((p) => ({
            pageNumber: p.pageNumber,
            content: p.markdown || '',
          }));
        }
      } catch (axdocError) {
        logger.warn(
          `axdoc.json lookup failed for ${pdf.file_name}: ${(axdocError as Error)?.message}`,
        );
      }
    }

    // 3) A live extraction, slow, only when nothing is cached.
    if (pageTexts.length === 0) {
      logger.warn(
        `No cached OCR for ${pdf.file_name}, falling back to live extraction`,
      );
      try {
        const extraction = await pdfService.extractPDFText(pdf.id, {
          splitPages: true,
        });
        pageTexts = extraction.pages.map((p) => ({
          pageNumber: p.pageNumber,
          content: p.content,
        }));
      } catch (extractError) {
        logger.error(
          `Live extraction failed for ${pdf.file_name}: ${(extractError as Error)?.message}`,
        );
        continue;
      }
    }

    const pdfContextLines: string[] = [];
    for (const page of pageTexts.filter((p) => p.content.trim().length > 0)) {
      const sourceId = `Source ${citationIndex}`;
      const pageNum = String(page.pageNumber);
      pdfContextLines.push(
        `[${sourceId} - Page ${pageNum}] (${pdf.file_name})\n${page.content}`,
      );
      citationMetadata[sourceId] = {
        fileName: pdf.file_name,
        pageNumber: pageNum,
        text: page.content.substring(0, 300),
      };
      citationIndex += 1;
    }
    if (pdfContextLines.length > 0) {
      contextParts.push(pdfContextLines.join('\n\n---\n\n'));
    }
  }

  const context = contextParts.join('\n\n---\n\n');
  if (context.trim().length === 0) return null;
  const citationCount = Object.keys(citationMetadata).length;
  logger.log(
    `PDF context injected (OCR-first): ${context.length} chars, ${citationCount} page sources from ${maxPdfs}/${pdfs.length} PDFs`,
  );
  return {
    instructions: INSTRUCTIONS,
    citationMetadataJson:
      citationCount > 0 ? JSON.stringify(citationMetadata, null, 2) : null,
    context,
    citationCount,
    used: maxPdfs,
    total: pdfs.length,
  };
}

/** The instructions, as the system text the streamed chat adds to its own. */
export function pdfContextSystem(ctx: PdfContext): string {
  return [
    ctx.instructions,
    ctx.citationMetadataJson
      ? `CITATION_METADATA_JSON:\n${ctx.citationMetadataJson}`
      : null,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The papers' text as the person's message that comes before the conversation. */
export function pdfContextUserText(ctx: PdfContext): string {
  return `PDF Context:\n${ctx.context}`;
}

/** The context as the messages the old route puts in front of the browser's conversation: the instructions and citation list as system messages, then the papers as a user message. */
export function pdfContextMessages(
  ctx: PdfContext,
): Array<{ role: 'system' | 'user'; content: string }> {
  const out: Array<{ role: 'system' | 'user'; content: string }> = [
    { role: 'system', content: ctx.instructions },
  ];
  if (ctx.citationMetadataJson)
    out.push({
      role: 'system',
      content: `CITATION_METADATA_JSON:\n${ctx.citationMetadataJson}`,
    });
  out.push({ role: 'user', content: pdfContextUserText(ctx) });
  return out;
}
