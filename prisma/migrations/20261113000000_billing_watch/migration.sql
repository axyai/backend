-- When each subscription began and when the last one ended, as Stripe's webhook reports them, for the operators' Billing page.

-- AlterTable
ALTER TABLE "user_billing" ADD COLUMN     "cancelled_at" TIMESTAMP(3),
ADD COLUMN     "subscribed_at" TIMESTAMP(3);
