-- CreateTable
CREATE TABLE "alert_states" (
    "kind" VARCHAR(80) NOT NULL,
    "open" BOOLEAN NOT NULL DEFAULT false,
    "opened_at" TIMESTAMP(3),
    "last_sent_at" TIMESTAMP(3),
    "cleared_at" TIMESTAMP(3),
    "summary" VARCHAR(500),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_states_pkey" PRIMARY KEY ("kind")
);
