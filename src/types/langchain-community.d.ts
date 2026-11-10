declare module '@langchain/community/document_loaders/fs/pdf' {
  export class PDFLoader {
    constructor(
      filePathOrBlob: string | Blob,
      options?: {
        splitPages?: boolean;
        parsedItemSeparator?: string;
        // Keep pdfjs loosely typed to avoid ESM/CJS type friction
        pdfjs?: any;
      },
    );

    // Provided by BufferLoader base class at runtime; keep broad typing
    load(): Promise<any[]>;
  }
}
