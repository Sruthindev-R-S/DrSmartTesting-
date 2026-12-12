CREATE TABLE "whatsapp_conversations" (
    "phone_number" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "state" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_conversations_pkey" PRIMARY KEY ("phone_number")
);

-- Prevent duplicate bookings if Meta retries the final inbound message.
ALTER TABLE "bookings" ADD COLUMN "whatsapp_message_id" TEXT;
CREATE UNIQUE INDEX "bookings_whatsapp_message_id_key" ON "bookings"("whatsapp_message_id");