import { pool } from "./prisma.js";

const SCHEMA_LOCK_KEY = "drsmart:ensure-razorpay-schema";
let inFlightEnsure: Promise<void> | null = null;

/**
 * Returns true when PostgreSQL reports a missing table (42P01) or column (42703).
 */
export function isMissingSchemaError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "42P01" || code === "42703";
}

/**
 * Idempotently ensures payment, webhook event, and doctor subscription tables/columns exist.
 * Useful when deploying to environments where `prisma migrate deploy` has not yet run.
 */
export async function ensureRazorpaySchema(): Promise<void> {
  if (inFlightEnsure) {
    return inFlightEnsure;
  }

  inFlightEnsure = (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SCHEMA_LOCK_KEY]);

      await client.query(`
        ALTER TABLE "bookings"
          ADD COLUMN IF NOT EXISTS "payment_status" TEXT NOT NULL DEFAULT 'unpaid',
          ADD COLUMN IF NOT EXISTS "razorpay_order_id" TEXT,
          ADD COLUMN IF NOT EXISTS "razorpay_payment_id" TEXT
      `);
      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS "bookings_razorpay_order_id_key"
        ON "bookings"("razorpay_order_id")
      `);

      await client.query(`
        ALTER TABLE "Doctor"
          ADD COLUMN IF NOT EXISTS "subscription_status" TEXT NOT NULL DEFAULT 'inactive',
          ADD COLUMN IF NOT EXISTS "subscription_plan" TEXT,
          ADD COLUMN IF NOT EXISTS "subscription_expires_at" TIMESTAMPTZ
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS "payments" (
          "id" SERIAL NOT NULL,
          "booking_id" INTEGER,
          "doctor_id" INTEGER,
          "razorpay_payment_id" TEXT,
          "razorpay_order_id" TEXT,
          "razorpay_payment_link_id" TEXT,
          "razorpay_subscription_id" TEXT,
          "razorpay_refund_id" TEXT,
          "event" TEXT NOT NULL,
          "status" TEXT NOT NULL,
          "amount" INTEGER NOT NULL,
          "amount_refunded" INTEGER NOT NULL DEFAULT 0,
          "currency" TEXT NOT NULL DEFAULT 'INR',
          "method" TEXT,
          "email" TEXT,
          "contact" TEXT,
          "error_code" TEXT,
          "error_description" TEXT,
          "notes" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "raw_payload" JSONB NOT NULL,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
        )
      `);
      await client.query(`
        ALTER TABLE "payments"
          ADD COLUMN IF NOT EXISTS "doctor_id" INTEGER,
          ADD COLUMN IF NOT EXISTS "razorpay_subscription_id" TEXT
      `);
      await client.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_booking_id_fkey') THEN
            ALTER TABLE "payments"
              ADD CONSTRAINT "payments_booking_id_fkey"
              FOREIGN KEY ("booking_id") REFERENCES "bookings"("id")
              ON DELETE SET NULL ON UPDATE CASCADE;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_doctor_id_fkey') THEN
            ALTER TABLE "payments"
              ADD CONSTRAINT "payments_doctor_id_fkey"
              FOREIGN KEY ("doctor_id") REFERENCES "Doctor"("id")
              ON DELETE SET NULL ON UPDATE CASCADE;
          END IF;
        END $$;
      `);
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS "payments_razorpay_payment_id_key" ON "payments"("razorpay_payment_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "payments_booking_id_idx" ON "payments"("booking_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "payments_doctor_id_idx" ON "payments"("doctor_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "payments_razorpay_order_id_idx" ON "payments"("razorpay_order_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "payments_razorpay_payment_link_id_idx" ON "payments"("razorpay_payment_link_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "payments_razorpay_subscription_id_idx" ON "payments"("razorpay_subscription_id")`);

      await client.query(`
        CREATE TABLE IF NOT EXISTS "razorpay_webhook_events" (
          "id" SERIAL NOT NULL,
          "event_id" TEXT,
          "event_name" TEXT NOT NULL,
          "account_id" TEXT,
          "razorpay_payment_id" TEXT,
          "razorpay_order_id" TEXT,
          "razorpay_refund_id" TEXT,
          "razorpay_payment_link_id" TEXT,
          "razorpay_subscription_id" TEXT,
          "payload" JSONB NOT NULL,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "razorpay_webhook_events_pkey" PRIMARY KEY ("id")
        )
      `);
      await client.query(`
        ALTER TABLE "razorpay_webhook_events"
          ADD COLUMN IF NOT EXISTS "razorpay_subscription_id" TEXT
      `);
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS "razorpay_webhook_events_event_id_key" ON "razorpay_webhook_events"("event_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "razorpay_webhook_events_event_name_idx" ON "razorpay_webhook_events"("event_name")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "razorpay_webhook_events_razorpay_payment_id_idx" ON "razorpay_webhook_events"("razorpay_payment_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "razorpay_webhook_events_razorpay_order_id_idx" ON "razorpay_webhook_events"("razorpay_order_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "razorpay_webhook_events_razorpay_subscription_id_idx" ON "razorpay_webhook_events"("razorpay_subscription_id")`);

      await client.query(`
        CREATE TABLE IF NOT EXISTS "subscription_plans" (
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
        )
      `);
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS "subscription_plans_razorpay_plan_id_key" ON "subscription_plans"("razorpay_plan_id")`);
      await client.query(`
        INSERT INTO "subscription_plans" ("code", "name", "description", "period", "interval", "amount", "currency", "total_count", "active")
        VALUES
          ('monthly', 'Monthly Plan', 'DrSmart Monthly Doctor Subscription (INR 699/month)', 'monthly', 1, 69900, 'INR', 12, true),
          ('yearly', 'Yearly Plan', 'DrSmart Yearly Doctor Subscription (INR 8099/year)', 'yearly', 1, 809900, 'INR', 10, true)
        ON CONFLICT ("code") DO NOTHING
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS "doctor_subscriptions" (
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
          CONSTRAINT "doctor_subscriptions_pkey" PRIMARY KEY ("id")
        )
      `);
      await client.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doctor_subscriptions_doctor_id_fkey') THEN
            ALTER TABLE "doctor_subscriptions"
              ADD CONSTRAINT "doctor_subscriptions_doctor_id_fkey"
              FOREIGN KEY ("doctor_id") REFERENCES "Doctor"("id")
              ON DELETE CASCADE ON UPDATE CASCADE;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doctor_subscriptions_plan_code_fkey') THEN
            ALTER TABLE "doctor_subscriptions"
              ADD CONSTRAINT "doctor_subscriptions_plan_code_fkey"
              FOREIGN KEY ("plan_code") REFERENCES "subscription_plans"("code")
              ON DELETE RESTRICT ON UPDATE CASCADE;
          END IF;
        END $$;
      `);
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS "doctor_subscriptions_razorpay_subscription_id_key" ON "doctor_subscriptions"("razorpay_subscription_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "doctor_subscriptions_doctor_id_idx" ON "doctor_subscriptions"("doctor_id")`);
      await client.query(`CREATE INDEX IF NOT EXISTS "doctor_subscriptions_status_idx" ON "doctor_subscriptions"("status")`);

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  })().finally(() => {
    inFlightEnsure = null;
  });

  return inFlightEnsure;
}

/**
 * Retries a DB operation once after ensuring Razorpay tables/columns exist if Postgres returns 42P01/42703.
 */
export async function withSchemaRetry<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isMissingSchemaError(error)) throw error;
    await ensureRazorpaySchema();
    return operation();
  }
}
