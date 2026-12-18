ALTER TABLE "Doctor"
  ADD COLUMN "subscription_status" TEXT NOT NULL DEFAULT 'inactive',
  ADD COLUMN "subscription_plan" TEXT,
  ADD COLUMN "subscription_expires_at" TIMESTAMPTZ;

ALTER TABLE "payments"
  ADD COLUMN "doctor_id" INTEGER,
  ADD COLUMN "razorpay_subscription_id" TEXT,
  ADD CONSTRAINT "payments_doctor_id_fkey"
    FOREIGN KEY ("doctor_id") REFERENCES "Doctor"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "payments_doctor_id_idx" ON "payments"("doctor_id");
CREATE INDEX "payments_razorpay_subscription_id_idx" ON "payments"("razorpay_subscription_id");

ALTER TABLE "razorpay_webhook_events"
  ADD COLUMN "razorpay_subscription_id" TEXT;

CREATE INDEX "razorpay_webhook_events_razorpay_subscription_id_idx" ON "razorpay_webhook_events"("razorpay_subscription_id");

CREATE TABLE "subscription_plans" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "period" TEXT NOT NULL,
    "interval" INTEGER NOT NULL DEFAULT 1,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "total_count" INTEGER NOT NULL DEFAULT 12,
    "razorpay_plan_id" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("code")
);

CREATE UNIQUE INDEX "subscription_plans_razorpay_plan_id_key" ON "subscription_plans"("razorpay_plan_id");

INSERT INTO "subscription_plans" ("code", "name", "description", "period", "interval", "amount", "currency", "total_count", "active")
VALUES
  ('monthly', 'Monthly Plan', 'DrSmart Monthly Doctor Subscription (INR 699/month)', 'monthly', 1, 69900, 'INR', 12, true),
  ('yearly', 'Yearly Plan', 'DrSmart Yearly Doctor Subscription (INR 8099/year)', 'yearly', 1, 809900, 'INR', 10, true)
ON CONFLICT ("code") DO UPDATE
SET "name" = EXCLUDED."name",
    "description" = EXCLUDED."description",
    "period" = EXCLUDED."period",
    "interval" = EXCLUDED."interval",
    "amount" = EXCLUDED."amount",
    "currency" = EXCLUDED."currency",
    "total_count" = EXCLUDED."total_count",
    "active" = EXCLUDED."active",
    "updated_at" = CURRENT_TIMESTAMP;

CREATE TABLE "doctor_subscriptions" (
    "id" SERIAL NOT NULL,
    "doctor_id" INTEGER NOT NULL,
    "plan_code" TEXT NOT NULL,
    "razorpay_subscription_id" TEXT NOT NULL,
    "razorpay_plan_id" TEXT NOT NULL,
    "razorpay_customer_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'created',
    "short_url" TEXT,
    "total_count" INTEGER NOT NULL,
    "paid_count" INTEGER NOT NULL DEFAULT 0,
    "remaining_count" INTEGER,
    "current_start" TIMESTAMPTZ,
    "current_end" TIMESTAMPTZ,
    "charge_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,
    "cancel_at_cycle_end" BOOLEAN NOT NULL DEFAULT false,
    "notes" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "raw_payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doctor_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "doctor_subscriptions_doctor_id_fkey"
      FOREIGN KEY ("doctor_id") REFERENCES "Doctor"("id")
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "doctor_subscriptions_plan_code_fkey"
      FOREIGN KEY ("plan_code") REFERENCES "subscription_plans"("code")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "doctor_subscriptions_razorpay_subscription_id_key" ON "doctor_subscriptions"("razorpay_subscription_id");
CREATE INDEX "doctor_subscriptions_doctor_id_idx" ON "doctor_subscriptions"("doctor_id");
CREATE INDEX "doctor_subscriptions_status_idx" ON "doctor_subscriptions"("status");
