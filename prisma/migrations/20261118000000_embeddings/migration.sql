-- Each passage's embedding for retrieval by meaning (ai/embeddings/), stored as bytes so plain Postgres holds it without the pgvector extension, with the provider, model, and size it was made with; the index finds the passages still to embed.

-- AlterTable
ALTER TABLE "pdf_chunks" ADD COLUMN     "embedding" BYTEA,
ADD COLUMN     "embedding_model" TEXT;

-- AlterTable
ALTER TABLE "recording_passages" ADD COLUMN     "embedding" BYTEA,
ADD COLUMN     "embedding_model" TEXT;

-- AlterTable
ALTER TABLE "source_passages" ADD COLUMN     "embedding" BYTEA,
ADD COLUMN     "embedding_model" TEXT;

-- CreateIndex
CREATE INDEX "pdf_chunks_embedding_model_idx" ON "pdf_chunks"("embedding_model");

-- CreateIndex
CREATE INDEX "recording_passages_embedding_model_idx" ON "recording_passages"("embedding_model");

-- CreateIndex
CREATE INDEX "source_passages_embedding_model_idx" ON "source_passages"("embedding_model");

