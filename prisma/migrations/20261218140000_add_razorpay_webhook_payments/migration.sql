ALTER TABLE "bookings"
  ADD COLUMN "payment_status" TEXT NOT NULL DEFAULT 'unpaid',
  ADD COLUMN "razorpay_order_id" TEXT,
  ADD COLUMN "razorpay_payment_id" TEXT;

CREATE UNIQUE INDEX "bookings_razorpay_order_id_key" ON "bookings"("razorpay_order_id");

CREATE TABLE "payments" (
    "id" SERIAL NOT NULL,
    "booking_id" INTEGER,
    "razorpay_payment_id" TEXT,
    "razorpay_order_id" TEXT,
    "razorpay_payment_link_id" TEXT,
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

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payments_booking_id_fkey"
      FOREIGN KEY ("booking_id") REFERENCES "bookings"("id")
      ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "payments_razorpay_payment_id_key" ON "payments"("razorpay_payment_id");
CREATE INDEX "payments_booking_id_idx" ON "payments"("booking_id");
CREATE INDEX "payments_razorpay_order_id_idx" ON "payments"("razorpay_order_id");
CREATE INDEX "payments_razorpay_payment_link_id_idx" ON "payments"("razorpay_payment_link_id");

CREATE TABLE "razorpay_webhook_events" (
    "id" SERIAL NOT NULL,
    "event_id" TEXT,
    "event_name" TEXT NOT NULL,
    "account_id" TEXT,
    "razorpay_payment_id" TEXT,
    "razorpay_order_id" TEXT,
    "razorpay_refund_id" TEXT,
    "razorpay_payment_link_id" TEXT,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "razorpay_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "razorpay_webhook_events_event_id_key" ON "razorpay_webhook_events"("event_id");
CREATE INDEX "razorpay_webhook_events_event_name_idx" ON "razorpay_webhook_events"("event_name");
CREATE INDEX "razorpay_webhook_events_razorpay_payment_id_idx" ON "razorpay_webhook_events"("razorpay_payment_id");
CREATE INDEX "razorpay_webhook_events_razorpay_order_id_idx" ON "razorpay_webhook_events"("razorpay_order_id");
