-- AlterTable
ALTER TABLE "chats" ADD COLUMN     "learn_phase" TEXT;

-- CreateTable
CREATE TABLE "learn_calls" (
    "id" TEXT NOT NULL,
    "chat_id" TEXT NOT NULL,
    "message_id" TEXT,
    "call_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "pauses" BOOLEAN NOT NULL DEFAULT false,
    "answer" JSONB,
    "grade" TEXT,
    "answered_at" TIMESTAMP(3),
    "answered_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learn_calls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "learn_calls_chat_id_created_at_idx" ON "learn_calls"("chat_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "learn_calls_chat_id_call_id_key" ON "learn_calls"("chat_id", "call_id");

-- AddForeignKey
ALTER TABLE "learn_calls" ADD CONSTRAINT "learn_calls_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
