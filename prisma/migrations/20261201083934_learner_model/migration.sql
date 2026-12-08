-- CreateTable
CREATE TABLE "propositions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "propositions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proposition_chains" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "premise_ids" TEXT[],
    "conclusion_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proposition_chains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proposition_evidence" (
    "id" TEXT NOT NULL,
    "proposition_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "signal" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "chat_id" TEXT,
    "message_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proposition_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "propositions_user_id_updated_at_idx" ON "propositions"("user_id", "updated_at");

-- CreateIndex
CREATE INDEX "proposition_chains_user_id_idx" ON "proposition_chains"("user_id");

-- CreateIndex
CREATE INDEX "proposition_evidence_proposition_id_created_at_idx" ON "proposition_evidence"("proposition_id", "created_at");

-- CreateIndex
CREATE INDEX "proposition_evidence_user_id_created_at_idx" ON "proposition_evidence"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "propositions" ADD CONSTRAINT "propositions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposition_chains" ADD CONSTRAINT "proposition_chains_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposition_evidence" ADD CONSTRAINT "proposition_evidence_proposition_id_fkey" FOREIGN KEY ("proposition_id") REFERENCES "propositions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
