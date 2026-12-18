import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import express from "express";
import type { PoolClient } from "pg";
import Razorpay from "razorpay";
import app from "../src/app.js";
import { withSchemaRetry } from "../src/config/ensureSchema.js";
import { pool } from "../src/config/prisma.js";
import razorpayWebhookRoutes from "../src/routes/razorpay.webhook.js";
import {
  parseRazorpayWebhookPayload,
  processRazorpayWebhook,
  verifyRazorpayWebhookSignature,
} from "../src/services/razorpay.webhook.js";

interface InMemoryPayment {
  id: number;
  booking_id: number | null;
  doctor_id: number | null;
  razorpay_payment_id: string | null;
  razorpay_order_id: string | null;
  razorpay_payment_link_id: string | null;
  razorpay_subscription_id: string | null;
  razorpay_refund_id: string | null;
  event: string;
  status: string;
  amount: number;
  amount_refunded: number;
  currency: string;
  method: string | null;
  email: string | null;
  contact: string | null;
  error_code: string | null;
  error_description: string | null;
  notes: unknown;
  raw_payload: unknown;
}

interface InMemoryBooking {
  id: number;
  status: boolean;
  payment_status: string;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
}

interface InMemoryWebhookEvent {
  id: number;
  event_id: string | null;
  event_name: string;
}

function signBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function createInMemoryDb(initialBookings: InMemoryBooking[] = []) {
  const webhookEvents: InMemoryWebhookEvent[] = [];
  const payments: InMemoryPayment[] = [];
  const bookings = new Map<number, InMemoryBooking>(
    initialBookings.map((booking) => [booking.id, { ...booking }]),
  );
  let nextEventId = 1;
  let nextPaymentId = 1;
  let releasedCount = 0;

  const connect = () => {
    const client = {
      async query(text: string, values: unknown[] = []) {
        if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("pg_advisory_xact_lock")) {
          return { rows: [], rowCount: 0 };
        }

        if (text.includes('INSERT INTO "razorpay_webhook_events"')) {
          const eventId = (values[0] as string | null) ?? null;
          const eventName = values[1] as string;
          if (eventId !== null && webhookEvents.some((item) => item.event_id === eventId)) {
            return { rows: [], rowCount: 0 };
          }
          const id = nextEventId++;
          webhookEvents.push({ id, event_id: eventId, event_name: eventName });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (text.includes('FROM "payments"') && text.includes('WHERE "razorpay_payment_id" = $1')) {
          const paymentId = values[0] as string;
          const found = [...payments].reverse().find((row) => row.razorpay_payment_id === paymentId);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('FROM "payments"') && text.includes('"razorpay_payment_id" IS NULL')) {
          const orderId = values[0] as string;
          const found = [...payments]
            .reverse()
            .find((row) => row.razorpay_order_id === orderId && row.razorpay_payment_id === null);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('SELECT "booking_id"') && text.includes('FROM "payments"')) {
          const orderId = values[0] as string;
          const found = [...payments]
            .reverse()
            .find((row) => row.razorpay_order_id === orderId && row.booking_id !== null);
          return { rows: found ? [{ booking_id: found.booking_id }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('FROM "payments"') && text.includes('WHERE "razorpay_order_id" = $1')) {
          const orderId = values[0] as string;
          const found = [...payments].reverse().find((row) => row.razorpay_order_id === orderId);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('FROM "payments"') && text.includes('WHERE "razorpay_payment_link_id" = $1')) {
          const linkId = values[0] as string;
          const found = [...payments].reverse().find((row) => row.razorpay_payment_link_id === linkId);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('FROM "bookings"') && text.includes('WHERE "id" = $1')) {
          const bookingId = values[0] as number;
          const found = bookings.get(bookingId);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('FROM "bookings"') && text.includes('WHERE "razorpay_order_id" = $1')) {
          const orderId = values[0] as string;
          const found = [...bookings.values()].find((row) => row.razorpay_order_id === orderId);
          return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
        }

        if (text.includes('UPDATE "payments"')) {
          const id = values[19] as number;
          const row = payments.find((item) => item.id === id);
          if (!row) return { rows: [], rowCount: 0 };

          row.booking_id = (values[0] as number | null) ?? row.booking_id;
          row.doctor_id = (values[1] as number | null) ?? row.doctor_id;
          row.razorpay_payment_id = (values[2] as string | null) ?? row.razorpay_payment_id;
          row.razorpay_order_id = (values[3] as string | null) ?? row.razorpay_order_id;
          row.razorpay_payment_link_id = (values[4] as string | null) ?? row.razorpay_payment_link_id;
          row.razorpay_subscription_id = (values[5] as string | null) ?? row.razorpay_subscription_id;
          row.razorpay_refund_id = (values[6] as string | null) ?? row.razorpay_refund_id;
          row.event = values[7] as string;
          row.status = values[8] as string;
          row.amount = values[9] as number;
          row.amount_refunded = values[10] as number;
          row.currency = values[11] as string;
          row.method = (values[12] as string | null) ?? row.method;
          row.email = (values[13] as string | null) ?? row.email;
          row.contact = (values[14] as string | null) ?? row.contact;
          row.error_code = (values[15] as string | null) ?? null;
          row.error_description = (values[16] as string | null) ?? null;
          row.notes = JSON.parse(values[17] as string);
          row.raw_payload = JSON.parse(values[18] as string);

          return { rows: [{ id: row.id }], rowCount: 1 };
        }

        if (text.includes('INSERT INTO "payments"')) {
          const id = nextPaymentId++;
          payments.push({
            id,
            booking_id: (values[0] as number | null) ?? null,
            doctor_id: (values[1] as number | null) ?? null,
            razorpay_payment_id: (values[2] as string | null) ?? null,
            razorpay_order_id: (values[3] as string | null) ?? null,
            razorpay_payment_link_id: (values[4] as string | null) ?? null,
            razorpay_subscription_id: (values[5] as string | null) ?? null,
            razorpay_refund_id: (values[6] as string | null) ?? null,
            event: values[7] as string,
            status: values[8] as string,
            amount: values[9] as number,
            amount_refunded: values[10] as number,
            currency: values[11] as string,
            method: (values[12] as string | null) ?? null,
            email: (values[13] as string | null) ?? null,
            contact: (values[14] as string | null) ?? null,
            error_code: (values[15] as string | null) ?? null,
            error_description: (values[16] as string | null) ?? null,
            notes: JSON.parse(values[17] as string),
            raw_payload: JSON.parse(values[18] as string),
          });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (text.includes('UPDATE "bookings"')) {
          const bookingId = values[4] as number;
          const booking = bookings.get(bookingId);
          if (!booking) return { rows: [], rowCount: 0 };

          booking.status = values[0] as boolean;
          booking.payment_status = values[1] as string;
          booking.razorpay_order_id = (values[2] as string | null) ?? null;
          booking.razorpay_payment_id = (values[3] as string | null) ?? null;
          return { rows: [], rowCount: 1 };
        }

        throw new Error(`Unexpected query: ${text}`);
      },
      release() {
        releasedCount += 1;
      },
    } as unknown as PoolClient;
    return client;
  };

  return {
    webhookEvents,
    payments,
    bookings,
    getReleasedCount: () => releasedCount,
    connect,
  };
}

const originalWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

afterEach(() => {
  mock.restoreAll();
  if (originalWebhookSecret === undefined) {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
  } else {
    process.env.RAZORPAY_WEBHOOK_SECRET = originalWebhookSecret;
  }
});

describe("Razorpay webhook signature and payload helpers", () => {
  it("validates genuine HMAC-SHA256 signatures matching Razorpay SDK and rejects tampering", () => {
    const secret = "rzp_test_webhook_secret_12345";
    const body = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_1" } } } });
    const signature = signBody(body, secret);

    assert.equal(Razorpay.validateWebhookSignature(body, signature, secret), true);
    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(body), signature, secret), true);
    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(body), signature.toUpperCase(), secret), true);

    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(`${body} `), signature, secret), false);
    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(body), `sha256=${signature}`, secret), false);
    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(body), "invalid", secret), false);
    assert.equal(verifyRazorpayWebhookSignature(Buffer.from(body), signature, ""), false);
  });

  it("validates webhook payload shapes", () => {
    assert.equal(parseRazorpayWebhookPayload(null), null);
    assert.equal(parseRazorpayWebhookPayload([]), null);
    assert.equal(parseRazorpayWebhookPayload({ event: "", payload: {} }), null);
    assert.equal(parseRazorpayWebhookPayload({ event: "payment.captured", payload: [] }), null);

    const parsed = parseRazorpayWebhookPayload({
      event: " payment.captured ",
      payload: { payment: { entity: { id: "pay_1" } } },
    });
    assert.equal(parsed?.event, "payment.captured");
  });
});

describe("processRazorpayWebhook", () => {
  it("records payment.captured, updates matching booking via notes.booking_id, and deduplicates retries", async () => {
    const db = createInMemoryDb([
      {
        id: 42,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    const payload = {
      event: "payment.captured",
      account_id: "acc_123",
      payload: {
        payment: {
          entity: {
            id: "pay_cap_1",
            order_id: "order_100",
            amount: 50000,
            currency: "INR",
            status: "captured",
            method: "upi",
            email: "patient@example.com",
            contact: "+919876543210",
            notes: { booking_id: "42" },
          },
        },
      },
    };

    const first = await processRazorpayWebhook(payload, "evt_001");
    assert.equal(first.status, "processed");
    assert.equal(first.booking_id, 42);
    assert.equal(first.booking_updated, true);
    assert.equal(first.payment_status, "captured");

    assert.equal(db.payments.length, 1);
    assert.equal(db.payments[0]?.status, "captured");
    assert.equal(db.payments[0]?.amount, 50000);
    assert.equal(db.payments[0]?.booking_id, 42);

    const booking = db.bookings.get(42);
    assert.equal(booking?.status, true);
    assert.equal(booking?.payment_status, "paid");
    assert.equal(booking?.razorpay_order_id, "order_100");
    assert.equal(booking?.razorpay_payment_id, "pay_cap_1");

    const duplicate = await processRazorpayWebhook(payload, "evt_001");
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.booking_updated, false);
    assert.equal(db.payments.length, 1);
    assert.equal(db.webhookEvents.length, 1);
  });

  it("handles out-of-order webhooks without downgrading paid bookings or captured payments", async () => {
    const db = createInMemoryDb([
      {
        id: 11,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: "order_11",
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    await processRazorpayWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_11",
              order_id: "order_11",
              amount: 25000,
              currency: "INR",
              status: "captured",
              notes: [],
            },
          },
        },
      },
      "evt_cap",
    );

    const lateAuthorized = await processRazorpayWebhook(
      {
        event: "payment.authorized",
        payload: {
          payment: {
            entity: {
              id: "pay_11",
              order_id: "order_11",
              amount: 25000,
              currency: "INR",
              status: "authorized",
              notes: [],
            },
          },
        },
      },
      "evt_auth_late",
    );

    assert.equal(lateAuthorized.payment_status, "captured");
    assert.equal(lateAuthorized.booking_updated, false);
    assert.equal(db.payments[0]?.status, "captured");
    assert.equal(db.bookings.get(11)?.status, true);
    assert.equal(db.bookings.get(11)?.payment_status, "paid");

    const lateFailed = await processRazorpayWebhook(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_11",
              order_id: "order_11",
              amount: 25000,
              currency: "INR",
              status: "failed",
              error_code: "BAD_REQUEST_ERROR",
              error_description: "Timeout",
              notes: [],
            },
          },
        },
      },
      "evt_fail_late",
    );

    assert.equal(lateFailed.payment_status, "captured");
    assert.equal(db.payments[0]?.error_code, null);
    assert.equal(db.bookings.get(11)?.payment_status, "paid");
  });

  it("keeps failed attempt history and confirms booking when retry payment succeeds on same order", async () => {
    const db = createInMemoryDb([
      {
        id: 15,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: "order_retry",
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    await processRazorpayWebhook(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_fail_1",
              order_id: "order_retry",
              amount: 30000,
              currency: "INR",
              status: "failed",
              error_code: "GATEWAY_ERROR",
              error_description: "Bank declined",
              notes: [],
            },
          },
        },
      },
      "evt_fail_1",
    );

    assert.equal(db.bookings.get(15)?.payment_status, "failed");
    assert.equal(db.bookings.get(15)?.status, false);
    assert.equal(db.bookings.get(15)?.razorpay_payment_id, "pay_fail_1");

    await processRazorpayWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_ok_2",
              order_id: "order_retry",
              amount: 30000,
              currency: "INR",
              status: "captured",
              method: "card",
              notes: [],
            },
          },
        },
      },
      "evt_ok_2",
    );

    assert.equal(db.payments.length, 2);
    assert.equal(db.payments[0]?.status, "failed");
    assert.equal(db.payments[1]?.status, "captured");
    assert.equal(db.bookings.get(15)?.status, true);
    assert.equal(db.bookings.get(15)?.payment_status, "paid");
    assert.equal(db.bookings.get(15)?.razorpay_payment_id, "pay_ok_2");
  });

  it("handles order.paid without payment entity and payment_link.paid via reference_id", async () => {
    const db = createInMemoryDb([
      {
        id: 7,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
      {
        id: 8,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    await processRazorpayWebhook(
      {
        event: "order.paid",
        payload: {
          order: {
            entity: {
              id: "order_only_7",
              amount: 40000,
              amount_paid: 40000,
              currency: "INR",
              receipt: "booking_7",
              status: "paid",
              notes: [],
            },
          },
        },
      },
      "evt_order_only",
    );

    assert.equal(db.bookings.get(7)?.status, true);
    assert.equal(db.bookings.get(7)?.payment_status, "paid");
    assert.equal(db.bookings.get(7)?.razorpay_order_id, "order_only_7");

    await processRazorpayWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_after_order_7",
              order_id: "order_only_7",
              amount: 40000,
              currency: "INR",
              status: "captured",
              notes: [],
            },
          },
        },
      },
      "evt_cap_after_order",
    );

    assert.equal(db.payments.length, 1);
    assert.equal(db.payments[0]?.razorpay_payment_id, "pay_after_order_7");
    assert.equal(db.bookings.get(7)?.razorpay_payment_id, "pay_after_order_7");

    await processRazorpayWebhook(
      {
        event: "payment_link.paid",
        payload: {
          payment_link: {
            entity: {
              id: "plink_8",
              reference_id: "8",
              order_id: "order_plink_8",
              amount: 60000,
              amount_paid: 60000,
              currency: "INR",
              status: "paid",
              customer: {
                email: "plink@example.com",
                contact: 9876500000,
              },
              notes: [],
            },
          },
          payment: {
            entity: {
              id: "pay_plink_8",
              order_id: "order_plink_8",
              amount: 60000,
              currency: "INR",
              status: "captured",
              method: "upi",
              notes: [],
            },
          },
        },
      },
      "evt_plink_8",
    );

    assert.equal(db.bookings.get(8)?.status, true);
    assert.equal(db.bookings.get(8)?.payment_status, "paid");
    assert.equal(db.payments[1]?.razorpay_payment_link_id, "plink_8");
    assert.equal(db.payments[1]?.booking_id, 8);
  });

  it("handles partial and full refunds and links booking via prior payment", async () => {
    const db = createInMemoryDb([
      {
        id: 21,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    await processRazorpayWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_ref_21",
              order_id: "order_ref_21",
              amount: 50000,
              currency: "INR",
              status: "captured",
              notes: { booking_id: 21 },
            },
          },
        },
      },
      "evt_pay_21",
    );

    const partial = await processRazorpayWebhook(
      {
        event: "refund.processed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_1",
              payment_id: "pay_ref_21",
              amount: 20000,
              currency: "INR",
              status: "processed",
              notes: [],
            },
          },
        },
      },
      "evt_rfnd_1",
    );

    assert.equal(partial.payment_status, "partially_refunded");
    assert.equal(db.payments[0]?.amount_refunded, 20000);
    assert.equal(db.bookings.get(21)?.payment_status, "partially_refunded");
    assert.equal(db.bookings.get(21)?.status, true);

    const full = await processRazorpayWebhook(
      {
        event: "refund.processed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_2",
              payment_id: "pay_ref_21",
              amount: 30000,
              currency: "INR",
              status: "processed",
              notes: [],
            },
          },
        },
      },
      "evt_rfnd_2",
    );

    assert.equal(full.payment_status, "refunded");
    assert.equal(db.payments[0]?.amount_refunded, 50000);
    assert.equal(db.bookings.get(21)?.payment_status, "refunded");
    assert.equal(db.bookings.get(21)?.status, false);
  });

  it("ignores unknown events after recording them and stores unmatched booking payments safely", async () => {
    const db = createInMemoryDb([]);
    mock.method(pool, "connect", async () => db.connect());

    const unmatched = await processRazorpayWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_missing_booking",
              order_id: "order_missing",
              amount: 10000,
              currency: "INR",
              status: "captured",
              notes: { booking_id: "9999" },
            },
          },
        },
      },
      "evt_unmatched",
    );

    assert.equal(unmatched.status, "processed");
    assert.equal(unmatched.booking_id, null);
    assert.equal(unmatched.booking_updated, false);
    assert.equal(db.payments[0]?.booking_id, null);

    const ignored = await processRazorpayWebhook(
      {
        event: "invoice.paid",
        payload: { invoice: { entity: { id: "inv_1" } } },
      },
      "evt_invoice",
    );

    assert.equal(ignored.status, "ignored");
    assert.equal(db.webhookEvents.length, 2);
  });

  it("rolls back and releases client when database query fails", async () => {
    const queries: string[] = [];
    let released = false;
    const failingClient = {
      async query(text: string) {
        queries.push(text);
        if (text.includes("INSERT INTO")) throw new Error("Simulated DB failure");
        return { rows: [], rowCount: 0 };
      },
      release() {
        released = true;
      },
    } as unknown as PoolClient;

    mock.method(pool, "connect", async () => failingClient);

    await assert.rejects(
      () =>
        processRazorpayWebhook(
          {
            event: "payment.captured",
            payload: { payment: { entity: { id: "pay_err", amount: 1000 } } },
          },
          "evt_err",
        ),
      /Simulated DB failure/,
    );

    assert.equal(queries.includes("BEGIN"), true);
    assert.equal(queries.includes("ROLLBACK"), true);
    assert.equal(released, true);
  });
});

describe("POST /webhooks/razorpay HTTP endpoint", () => {
  it("verifies configuration, signature, payload validation, rawBody capture, and error codes", async () => {
    const db = createInMemoryDb([
      {
        id: 55,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    app.use("/webhooks/razorpay", razorpayWebhookRoutes);

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });

    try {
      const address = server.address() as { port: number };
      const url = `http://127.0.0.1:${address.port}/webhooks/razorpay`;

      delete process.env.RAZORPAY_WEBHOOK_SECRET;
      const unconfigured = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "payment.captured", payload: {} }),
      });
      assert.equal(unconfigured.status, 503);

      process.env.RAZORPAY_WEBHOOK_SECRET = "super_secret_webhook_key";

      const rawValidPayload = JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_http_55",
              order_id: "order_http_55",
              amount: 75000,
              currency: "INR",
              status: "captured",
              notes: { booking_id: "55" },
            },
          },
        },
      });

      const missingSig = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawValidPayload,
      });
      assert.equal(missingSig.status, 401);

      const badSig = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": "0".repeat(64),
        },
        body: rawValidPayload,
      });
      assert.equal(badSig.status, 401);

      const invalidPayloadRaw = JSON.stringify({ event: "", payload: {} });
      const invalidPayloadRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": signBody(invalidPayloadRaw, process.env.RAZORPAY_WEBHOOK_SECRET),
        },
        body: invalidPayloadRaw,
      });
      assert.equal(invalidPayloadRes.status, 400);

      // Include extra formatting whitespace to verify rawBody (not re-serialized JSON) is signed.
      const prettyPayload = `{\n  "event": "payment.captured",\n  "payload": {\n    "payment": {\n      "entity": {\n        "id": "pay_http_55",\n        "order_id": "order_http_55",\n        "amount": 75000,\n        "currency": "INR",\n        "status": "captured",\n        "notes": { "booking_id": "55" }\n      }\n    }\n  }\n}`;
      const sig = signBody(prettyPayload, process.env.RAZORPAY_WEBHOOK_SECRET);

      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": sig,
          "X-Razorpay-Event-Id": "evt_http_55",
        },
        body: prettyPayload,
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as {
        ok: boolean;
        status: string;
        booking_id: number;
        booking_updated: boolean;
      };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.status, "processed");
      assert.equal(okJson.booking_id, 55);
      assert.equal(okJson.booking_updated, true);
      assert.equal(db.bookings.get(55)?.status, true);
      assert.equal(db.bookings.get(55)?.payment_status, "paid");

      const retryRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": sig,
          "X-Razorpay-Event-Id": "evt_http_55",
        },
        body: prettyPayload,
      });
      assert.equal(retryRes.status, 200);
      const retryJson = (await retryRes.json()) as { ok: boolean; status: string };
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.status, "duplicate");

      mock.method(pool, "connect", async () => {
        throw new Error("DB down");
      });
      const dbErrRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": sig,
          "X-Razorpay-Event-Id": "evt_http_err",
        },
        body: prettyPayload,
      });
      assert.equal(dbErrRes.status, 500);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("works when mounted on a standalone express app and rejects malformed JSON with 400", async () => {
    const db = createInMemoryDb([
      {
        id: 66,
        status: false,
        payment_status: "unpaid",
        razorpay_order_id: null,
        razorpay_payment_id: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());
    process.env.RAZORPAY_WEBHOOK_SECRET = "standalone_secret";

    const standalone = express();
    standalone.use("/webhooks/razorpay", razorpayWebhookRoutes);

    const server = await new Promise<ReturnType<typeof standalone.listen>>((resolve) => {
      const listener = standalone.listen(0, "127.0.0.1", () => resolve(listener));
    });

    try {
      const address = server.address() as { port: number };
      const url = `http://127.0.0.1:${address.port}/webhooks/razorpay`;

      const badJsonRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": signBody("{not-json", process.env.RAZORPAY_WEBHOOK_SECRET),
        },
        body: "{not-json",
      });
      assert.equal(badJsonRes.status, 400);

      const rawBody = JSON.stringify({
        event: "payment.authorized",
        payload: {
          payment: {
            entity: {
              id: "pay_standalone_66",
              order_id: "order_standalone_66",
              amount: 35000,
              currency: "INR",
              status: "authorized",
              notes: { booking_id: "66" },
            },
          },
        },
      });

      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": signBody(rawBody, process.env.RAZORPAY_WEBHOOK_SECRET),
          "X-Razorpay-Event-Id": "evt_standalone_66",
        },
        body: rawBody,
      });
      assert.equal(okRes.status, 200);
      assert.equal(db.bookings.get(66)?.payment_status, "authorized");
      assert.equal(db.bookings.get(66)?.status, false);

      const getRes = await fetch(url);
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as { ok: boolean; configured: boolean };
      assert.equal(getJson.ok, true);
      assert.equal(getJson.configured, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("bootstraps missing tables on 42P01 and retries automatically via withSchemaRetry", async () => {
    const ddlQueries: string[] = [];
    const schemaClient = {
      async query(text: string) {
        ddlQueries.push(text);
        return { rows: [], rowCount: 0 };
      },
      release() {},
    } as unknown as PoolClient;

    mock.method(pool, "connect", async () => schemaClient);

    let attempts = 0;
    const result = await withSchemaRetry(async () => {
      attempts += 1;
      if (attempts === 1) {
        const missingTableError = new Error('relation "razorpay_webhook_events" does not exist') as Error & {
          code: string;
        };
        missingTableError.code = "42P01";
        throw missingTableError;
      }
      return "recovered";
    });

    assert.equal(result, "recovered");
    assert.equal(attempts, 2);
    assert.equal(ddlQueries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "razorpay_webhook_events"')), true);
    assert.equal(ddlQueries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "subscription_plans"')), true);
  });
});
