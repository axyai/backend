import { Injectable, Logger } from '@nestjs/common';
import { Document, VectorStoreIndex, MetadataMode, Settings } from 'llamaindex';
import { OpenAIEmbedding, OpenAI } from '@llamaindex/openai';

interface Citation {
  pageNumber: number;
  text: string;
  score?: number;
}

interface RAGResponse {
  answer: string;
  citations: Citation[];
}

@Injectable()
export class PDFRAGService {
  private readonly logger = new Logger(PDFRAGService.name);

  constructor() {
    // Configure LlamaIndex with OpenAI embeddings and LLM
    if (process.env.OPENAI_API_KEY) {
      try {
        Settings.embedModel = new OpenAIEmbedding({
          apiKey: process.env.OPENAI_API_KEY,
          model: 'text-embedding-3-small',
        });
        Settings.llm = new OpenAI({
          apiKey: process.env.OPENAI_API_KEY,
          model: 'gpt-3.5-turbo',
        });
        this.logger.log('✅ OpenAI embeddings & LLM configured for RAG');
      } catch (error) {
        this.logger.warn('Failed to configure OpenAI:', error);
      }
    } else {
      this.logger.warn('OPENAI_API_KEY not set - will use full-text fallback');
    }
  }

  /**
   * Query PDF content with citations using CitationQueryEngine
   */
  async queryWithCitations(
    pdfPages: Array<{ pageNumber: number; content: string; metadata: any }>,
    query: string,
    fileName: string,
  ): Promise<RAGResponse> {
    try {
      // Convert PDF pages to LlamaIndex Documents
      const documents = pdfPages.map((page) => {
        return new Document({
          text: page.content,
          metadata: {
            pageNumber: page.pageNumber,
            fileName: fileName,
            ...page.metadata,
          },
        });
      });

      this.logger.log(
        `Creating vector index for ${documents.length} pages from ${fileName}`,
      );

      // Create vector store index
      const index = await VectorStoreIndex.fromDocuments(documents);

      // Create query engine with similarity top k
      const queryEngine = index.asQueryEngine({
        similarityTopK: 5,
      });

      // Query using the engine
      const response = await queryEngine.query({ query });

      // Extract citations from source nodes
      const citations: Citation[] = (response.sourceNodes || []).map(
        (node, idx) => ({
          pageNumber: node.node.metadata.pageNumber || 0,
          text:
            node.node.getContent(MetadataMode.NONE).substring(0, 300) + '...',
          score: node.score,
        }),
      );

      // Build context from retrieved nodes with citation markers
      const contextParts = (response.sourceNodes || []).map((node, idx) => {
        const pageNum = node.node.metadata.pageNumber || 'unknown';
        return `[Source ${idx + 1} - Page ${pageNum}]:\n${node.node.getContent(MetadataMode.NONE)}`;
      });

      const context = contextParts.join('\n\n---\n\n');

      this.logger.log(`Retrieved ${citations.length} citations for query`);

      return {
        answer: context, // The context with citations that will be sent to the LLM
        citations,
      };
    } catch (error) {
      this.logger.error(`RAG query failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get relevant context for a query across multiple PDFs
   */
  async getRelevantContext(
    pdfsData: Array<{
      fileName: string;
      pages: Array<{ pageNumber: number; content: string; metadata: any }>;
    }>,
    query: string,
  ): Promise<{ context: string; citations: Citation[] }> {
    const allCitations: Citation[] = [];
    const contextParts: string[] = [];

    for (const pdf of pdfsData) {
      const result = await this.queryWithCitations(
        pdf.pages,
        query,
        pdf.fileName,
      );

      contextParts.push(`\n[PDF: ${pdf.fileName}]\n${result.answer}`);
      allCitations.push(...result.citations);
    }

    return {
      context: contextParts.join('\n\n'),
      citations: allCitations,
    };
  }
}
