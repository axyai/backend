-- AlterTable
ALTER TABLE "connections" ADD COLUMN     "sync_claimed_at" TIMESTAMP(3),
ADD COLUMN     "sync_cursor" TEXT,
ADD COLUMN     "sync_error" TEXT,
ADD COLUMN     "sync_status" TEXT,
ADD COLUMN     "sync_summary" JSONB,
ADD COLUMN     "synced_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "zotero_records" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "folder_id" TEXT,
    "item_id" TEXT,
    "parent_key" TEXT,
    "name" TEXT,
    "tags" JSONB,
    "collections" JSONB,
    "pdf_key" TEXT,
    "pdf_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "zotero_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "zotero_records_item_id_idx" ON "zotero_records"("item_id");

-- CreateIndex
CREATE INDEX "zotero_records_folder_id_idx" ON "zotero_records"("folder_id");

-- CreateIndex
CREATE INDEX "zotero_records_connection_id_parent_key_idx" ON "zotero_records"("connection_id", "parent_key");

-- CreateIndex
CREATE UNIQUE INDEX "zotero_records_connection_id_kind_key_key" ON "zotero_records"("connection_id", "kind", "key");

-- AddForeignKey
ALTER TABLE "zotero_records" ADD CONSTRAINT "zotero_records_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "zotero_records" ADD CONSTRAINT "zotero_records_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "library_folders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "zotero_records" ADD CONSTRAINT "zotero_records_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

