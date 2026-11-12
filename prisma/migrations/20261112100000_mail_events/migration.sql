-- What Resend reports about the mail Axya sends (its webhook), and the addresses mail is no longer sent to.

-- CreateTable
CREATE TABLE "email_events" (
    "id" TEXT NOT NULL,
    "email_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "detail" TEXT,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_suppressions" (
    "address" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("address")
);

-- CreateIndex
CREATE INDEX "email_events_occurred_at_idx" ON "email_events"("occurred_at");

-- CreateIndex
CREATE INDEX "email_events_type_occurred_at_idx" ON "email_events"("type", "occurred_at");

-- CreateIndex
CREATE INDEX "email_events_recipient_idx" ON "email_events"("recipient");

-- CreateIndex
CREATE INDEX "email_events_email_id_idx" ON "email_events"("email_id");

