import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import { verifyRazorpaySignature } from "../config/razorpay.js";
import {
  applyRazorpaySubscriptionWebhook,
  type RazorpaySubscriptionEntity,
} from "./subscription.js";

export interface RazorpayPaymentEntity {
  id?: string;
  entity?: string;
  amount?: number | string;
  currency?: string;
  status?: string;
  order_id?: string | null;
  subscription_id?: string | null;
  method?: string | null;
  amount_refunded?: number | string | null;
  refund_status?: string | null;
  email?: string | null;
  contact?: string | number | null;
  error_code?: string | null;
  error_description?: string | null;
  notes?: unknown;
  [key: string]: unknown;
}

export interface RazorpayOrderEntity {
  id?: string;
  entity?: string;
  amount?: number | string;
  amount_paid?: number | string;
  amount_due?: number | string;
  currency?: string;
  receipt?: string | null;
  status?: string;
  notes?: unknown;
  [key: string]: unknown;
}

export interface RazorpayRefundEntity {
  id?: string;
  entity?: string;
  amount?: number | string;
  currency?: string;
  payment_id?: string;
  status?: string;
  notes?: unknown;
  [key: string]: unknown;
}

export interface RazorpayPaymentLinkEntity {
  id?: string;
  entity?: string;
  reference_id?: string | null;
  order_id?: string | null;
  amount?: number | string;
  amount_paid?: number | string;
  currency?: string;
  status?: string;
  customer?: {
    name?: string | null;
    email?: string | null;
    contact?: string | number | null;
  } | null;
  notes?: unknown;
  [key: string]: unknown;
}

export interface RazorpayWebhookPayload {
  entity?: string;
  account_id?: string;
  event: string;
  contains?: string[];
  payload: {
    payment?: { entity?: RazorpayPaymentEntity };
    order?: { entity?: RazorpayOrderEntity };
    refund?: { entity?: RazorpayRefundEntity };
    payment_link?: { entity?: RazorpayPaymentLinkEntity };
    subscription?: { entity?: RazorpaySubscriptionEntity };
    [key: string]: unknown;
  };
  created_at?: number;
}

export interface RazorpayWebhookProcessResult {
  status: "processed" | "duplicate" | "ignored";
  event: string;
  event_id: string | null;
  payment_id: number | null;
  razorpay_payment_id: string | null;
  razorpay_order_id: string | null;
  razorpay_refund_id: string | null;
  razorpay_payment_link_id: string | null;
  razorpay_subscription_id: string | null;
  booking_id: number | null;
  doctor_id: number | null;
  payment_status: string | null;
  subscription_status: string | null;
  booking_updated: boolean;
  subscription_updated: boolean;
}

interface StoredPaymentRow {
  id: number;
  booking_id: number | null;
  doctor_id: number | null;
  razorpay_payment_id: string | null;
  razorpay_order_id: string | null;
  razorpay_payment_link_id: string | null;
  razorpay_subscription_id: string | null;
  razorpay_refund_id: string | null;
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
}

interface BookingRow {
  id: number;
  status: boolean;
  payment_status: string;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
}

interface EventTransitionDecision {
  handled: true;
  paymentStatus: string | null;
  bookingPaymentStatus: string | null;
  isRefundEvent: boolean;
  isFailureEvent: boolean;
  isFullRefund: boolean;
  amount: number;
  amountRefunded: number;
}

const PAYMENT_STATUS_RANK: Record<string, number> = {
  created: 1,
  failed: 2,
  expired: 2,
  cancelled: 2,
  authorized: 3,
  partially_paid: 4,
  captured: 5,
  partially_refunded: 6,
  refunded: 7,
};

const BOOKING_PAYMENT_RANK: Record<string, number> = {
  unpaid: 1,
  failed: 2,
  expired: 2,
  cancelled: 2,
  authorized: 3,
  partially_paid: 4,
  paid: 5,
  partially_refunded: 6,
  refunded: 7,
};

const SUBSCRIPTION_EVENTS = new Set([
  "subscription.authenticated",
  "subscription.activated",
  "subscription.charged",
  "subscription.pending",
  "subscription.halted",
  "subscription.cancelled",
  "subscription.completed",
  "subscription.paused",
  "subscription.resumed",
]);

const SUPPORTED_EVENTS = new Set([
  "payment.authorized",
  "payment.captured",
  "payment.failed",
  "order.paid",
  "payment_link.paid",
  "payment_link.partially_paid",
  "payment_link.expired",
  "payment_link.cancelled",
  "refund.created",
  "refund.processed",
  "refund.failed",
  ...SUBSCRIPTION_EVENTS,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function asContactString(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return asNonEmptyString(value);
}

function normalizeNotes(value: unknown): Record<string, unknown> {
  // Razorpay serializes empty notes as [] instead of {} on some endpoints.
  return isPlainObject(value) ? value : {};
}

function parseAmountSubunits(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    const truncated = Math.trunc(value);
    return truncated >= 0 && Number.isSafeInteger(truncated) ? truncated : 0;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

function parseBookingIdReference(value: unknown, allowBareDigits: boolean): number | null {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  const pattern = allowBareDigits ? /^(?:booking[-_:]?)?(\d+)$/i : /^booking[-_:](\d+)$/i;
  const match = raw.match(pattern);
  return match ? parsePositiveInt(match[1]) : null;
}

function extractEntity<T extends Record<string, unknown>>(container: unknown): T | null {
  if (!isPlainObject(container) || !isPlainObject(container.entity)) return null;
  return container.entity as T;
}

/**
 * Verifies a Razorpay webhook X-Razorpay-Signature header against the raw request body.
 */
export function verifyRazorpayWebhookSignature(
  rawBody: Buffer | string,
  signature: string,
  secret: string,
): boolean {
  return verifyRazorpaySignature(rawBody, signature, secret);
}

/**
 * Validates and normalizes the incoming Razorpay webhook JSON object.
 */
export function parseRazorpayWebhookPayload(body: unknown): RazorpayWebhookPayload | null {
  if (!isPlainObject(body)) return null;
  const event = asNonEmptyString(body.event);
  if (!event || !isPlainObject(body.payload)) return null;

  return {
    ...(body as Omit<RazorpayWebhookPayload, "event" | "payload">),
    event,
    payload: body.payload as RazorpayWebhookPayload["payload"],
  };
}

function resolveNextPaymentStatus(currentStatus: string | null, targetStatus: string): string {
  if (!currentStatus) return targetStatus;
  const currentRank = PAYMENT_STATUS_RANK[currentStatus] ?? 0;
  const targetRank = PAYMENT_STATUS_RANK[targetStatus] ?? 0;
  return targetRank >= currentRank ? targetStatus : currentStatus;
}

function resolveNextBookingPaymentState(
  currentPaymentStatus: string,
  currentStatus: boolean,
  targetBookingPaymentStatus: string,
): { changed: boolean; paymentStatus: string; status: boolean } {
  const currentRank = BOOKING_PAYMENT_RANK[currentPaymentStatus] ?? 0;
  const targetRank = BOOKING_PAYMENT_RANK[targetBookingPaymentStatus] ?? 0;
  if (targetRank < currentRank) {
    return { changed: false, paymentStatus: currentPaymentStatus, status: currentStatus };
  }

  let nextStatus = currentStatus;
  if (targetBookingPaymentStatus === "paid") {
    nextStatus = true;
  } else if (targetBookingPaymentStatus === "refunded") {
    nextStatus = false;
  }

  const changed =
    targetBookingPaymentStatus !== currentPaymentStatus || nextStatus !== currentStatus;

  return {
    changed,
    paymentStatus: targetBookingPaymentStatus,
    status: nextStatus,
  };
}

function buildEventDecision(
  eventName: string,
  existingPayment: StoredPaymentRow | null,
  paymentEntity: RazorpayPaymentEntity | null,
  orderEntity: RazorpayOrderEntity | null,
  refundEntity: RazorpayRefundEntity | null,
  paymentLinkEntity: RazorpayPaymentLinkEntity | null,
  refundId: string | null,
): EventTransitionDecision | { handled: false } {
  if (!SUPPORTED_EVENTS.has(eventName)) {
    return { handled: false };
  }

  const baseAmount =
    parseAmountSubunits(paymentEntity?.amount)
    || parseAmountSubunits(orderEntity?.amount)
    || parseAmountSubunits(paymentLinkEntity?.amount)
    || existingPayment?.amount
    || parseAmountSubunits(refundEntity?.amount);

  const existingRefunded = existingPayment?.amount_refunded ?? 0;

  switch (eventName) {
    case "payment.authorized":
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, "authorized"),
        bookingPaymentStatus: "authorized",
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "payment.captured":
    case "order.paid":
    case "payment_link.paid":
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, "captured"),
        bookingPaymentStatus: "paid",
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "subscription.charged":
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, "captured"),
        bookingPaymentStatus: null,
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "subscription.authenticated":
    case "subscription.activated":
    case "subscription.pending":
    case "subscription.halted":
    case "subscription.cancelled":
    case "subscription.completed":
    case "subscription.paused":
    case "subscription.resumed":
      return {
        handled: true,
        paymentStatus: paymentEntity ? resolveNextPaymentStatus(existingPayment?.status ?? null, "captured") : null,
        bookingPaymentStatus: null,
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "payment.failed":
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, "failed"),
        bookingPaymentStatus: "failed",
        isRefundEvent: false,
        isFailureEvent: true,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "payment_link.partially_paid":
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, "partially_paid"),
        bookingPaymentStatus: "partially_paid",
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "payment_link.expired":
    case "payment_link.cancelled": {
      const terminalStatus = eventName === "payment_link.expired" ? "expired" : "cancelled";
      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, terminalStatus),
        bookingPaymentStatus: terminalStatus,
        isRefundEvent: false,
        isFailureEvent: false,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    }
    case "refund.failed":
      return {
        handled: true,
        paymentStatus: existingPayment?.status ?? "captured",
        bookingPaymentStatus: "paid",
        isRefundEvent: true,
        isFailureEvent: true,
        isFullRefund: false,
        amount: baseAmount,
        amountRefunded: existingRefunded,
      };
    case "refund.created":
    case "refund.processed": {
      const refundAmount = parseAmountSubunits(refundEntity?.amount);
      const refundStatus = asNonEmptyString(refundEntity?.status);
      const isProcessed =
        eventName === "refund.processed"
        || refundStatus === "processed"
        || paymentEntity?.refund_status === "full";

      let totalRefunded = existingRefunded;
      if (paymentEntity && paymentEntity.amount_refunded !== undefined && paymentEntity.amount_refunded !== null) {
        totalRefunded = Math.max(parseAmountSubunits(paymentEntity.amount_refunded), existingRefunded);
      } else if (isProcessed && refundAmount > 0) {
        const alreadyCountedSameRefund =
          Boolean(refundId && existingPayment?.razorpay_refund_id === refundId)
          && existingRefunded >= refundAmount;
        totalRefunded = alreadyCountedSameRefund ? existingRefunded : existingRefunded + refundAmount;
      }

      if (!isProcessed) {
        return {
          handled: true,
          paymentStatus: existingPayment?.status ?? "captured",
          bookingPaymentStatus: "paid",
          isRefundEvent: true,
          isFailureEvent: false,
          isFullRefund: false,
          amount: baseAmount,
          amountRefunded: totalRefunded,
        };
      }

      const isFullRefund =
        paymentEntity?.refund_status === "full"
        || paymentEntity?.status === "refunded"
        || (baseAmount > 0 && totalRefunded >= baseAmount);
      const targetRefundStatus = isFullRefund ? "refunded" : "partially_refunded";

      return {
        handled: true,
        paymentStatus: resolveNextPaymentStatus(existingPayment?.status ?? null, targetRefundStatus),
        bookingPaymentStatus: targetRefundStatus,
        isRefundEvent: true,
        isFailureEvent: false,
        isFullRefund,
        amount: baseAmount,
        amountRefunded: totalRefunded,
      };
    }
    default:
      return { handled: false };
  }
}

async function acquireWebhookLocks(
  client: PoolClient,
  paymentId: string | null,
  orderId: string | null,
  paymentLinkId: string | null,
): Promise<void> {
  const lockKeys: string[] = [];
  if (orderId) lockKeys.push(`razorpay:order:${orderId}`);
  if (paymentId) lockKeys.push(`razorpay:payment:${paymentId}`);
  if (paymentLinkId) lockKeys.push(`razorpay:plink:${paymentLinkId}`);
  lockKeys.sort();

  for (const key of lockKeys) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
  }
}

const PAYMENT_SELECT_COLUMNS = `
  "id", "booking_id", "doctor_id", "razorpay_payment_id", "razorpay_order_id",
  "razorpay_payment_link_id", "razorpay_subscription_id", "razorpay_refund_id", "status", "amount",
  "amount_refunded", "currency", "method", "email", "contact",
  "error_code", "error_description", "notes"
`.trim();

async function queryLatestPayment(
  client: PoolClient,
  whereSql: string,
  values: unknown[],
): Promise<StoredPaymentRow | null> {
  const result = await client.query<StoredPaymentRow>(
    `SELECT ${PAYMENT_SELECT_COLUMNS}
     FROM "payments"
     WHERE ${whereSql}
     ORDER BY "id" DESC
     LIMIT 1`,
    values,
  );
  return result.rows[0] ?? null;
}

async function findExistingPayment(
  client: PoolClient,
  paymentId: string | null,
  orderId: string | null,
  paymentLinkId: string | null,
): Promise<{ row: StoredPaymentRow | null; fallbackOrderBookingId: number | null }> {
  if (paymentId) {
    const byPaymentId = await queryLatestPayment(client, `"razorpay_payment_id" = $1`, [paymentId]);
    if (byPaymentId) {
      return { row: byPaymentId, fallbackOrderBookingId: byPaymentId.booking_id };
    }

    if (orderId) {
      // Match an order-level placeholder created before payment_id was known (e.g. order.paid without payment entity),
      // while leaving distinct failed payment attempts intact as separate rows.
      const orderPlaceholder = await queryLatestPayment(
        client,
        `"razorpay_order_id" = $1 AND "razorpay_payment_id" IS NULL`,
        [orderId],
      );
      if (orderPlaceholder) {
        return {
          row: orderPlaceholder,
          fallbackOrderBookingId: orderPlaceholder.booking_id,
        };
      }

      const priorOrderBooking = await client.query<{ booking_id: number | null }>(
        `SELECT "booking_id"
         FROM "payments"
         WHERE "razorpay_order_id" = $1 AND "booking_id" IS NOT NULL
         ORDER BY "id" DESC
         LIMIT 1`,
        [orderId],
      );
      return {
        row: null,
        fallbackOrderBookingId: priorOrderBooking.rows[0]?.booking_id ?? null,
      };
    }

    return { row: null, fallbackOrderBookingId: null };
  }

  if (orderId) {
    const byOrderId = await queryLatestPayment(client, `"razorpay_order_id" = $1`, [orderId]);
    return { row: byOrderId, fallbackOrderBookingId: byOrderId?.booking_id ?? null };
  }

  if (paymentLinkId) {
    const byPaymentLink = await queryLatestPayment(client, `"razorpay_payment_link_id" = $1`, [paymentLinkId]);
    return { row: byPaymentLink, fallbackOrderBookingId: byPaymentLink?.booking_id ?? null };
  }

  return { row: null, fallbackOrderBookingId: null };
}

async function lockMatchingBooking(
  client: PoolClient,
  knownBookingId: number | null,
  orderId: string | null,
  candidateBookingId: number | null,
): Promise<BookingRow | null> {
  if (knownBookingId !== null) {
    const byKnownId = await client.query<BookingRow>(
      `SELECT "id", "status", "payment_status", "razorpay_order_id", "razorpay_payment_id"
       FROM "bookings"
       WHERE "id" = $1
       FOR UPDATE`,
      [knownBookingId],
    );
    if (byKnownId.rows[0]) return byKnownId.rows[0];
  }

  if (orderId) {
    const byOrderId = await client.query<BookingRow>(
      `SELECT "id", "status", "payment_status", "razorpay_order_id", "razorpay_payment_id"
       FROM "bookings"
       WHERE "razorpay_order_id" = $1
       FOR UPDATE`,
      [orderId],
    );
    if (byOrderId.rows[0]) return byOrderId.rows[0];
  }

  if (candidateBookingId !== null && candidateBookingId !== knownBookingId) {
    const byCandidateId = await client.query<BookingRow>(
      `SELECT "id", "status", "payment_status", "razorpay_order_id", "razorpay_payment_id"
       FROM "bookings"
       WHERE "id" = $1
       FOR UPDATE`,
      [candidateBookingId],
    );
    if (byCandidateId.rows[0]) return byCandidateId.rows[0];
  }

  return null;
}

/**
 * Records a verified Razorpay webhook event, upserts payment state, and updates any matching booking atomically.
 */
export async function processRazorpayWebhook(
  webhookPayload: RazorpayWebhookPayload,
  eventId: string | null,
): Promise<RazorpayWebhookProcessResult> {
  const paymentEntity = extractEntity<RazorpayPaymentEntity>(webhookPayload.payload.payment);
  const orderEntity = extractEntity<RazorpayOrderEntity>(webhookPayload.payload.order);
  const refundEntity = extractEntity<RazorpayRefundEntity>(webhookPayload.payload.refund);
  const paymentLinkEntity = extractEntity<RazorpayPaymentLinkEntity>(webhookPayload.payload.payment_link);
  const subscriptionEntity = extractEntity<RazorpaySubscriptionEntity>(webhookPayload.payload.subscription);

  const paymentId =
    asNonEmptyString(paymentEntity?.id)
    ?? asNonEmptyString(refundEntity?.payment_id);
  const orderId =
    asNonEmptyString(paymentEntity?.order_id)
    ?? asNonEmptyString(orderEntity?.id)
    ?? asNonEmptyString(paymentLinkEntity?.order_id);
  const refundId = asNonEmptyString(refundEntity?.id);
  const paymentLinkId = asNonEmptyString(paymentLinkEntity?.id);
  const subscriptionId =
    asNonEmptyString(subscriptionEntity?.id)
    ?? asNonEmptyString(paymentEntity?.subscription_id);
  const accountId = asNonEmptyString(webhookPayload.account_id);

  const mergedNotes: Record<string, unknown> = {
    ...normalizeNotes(orderEntity?.notes),
    ...normalizeNotes(paymentLinkEntity?.notes),
    ...normalizeNotes(subscriptionEntity?.notes),
    ...normalizeNotes(paymentEntity?.notes),
    ...normalizeNotes(refundEntity?.notes),
  };

  const candidateBookingId =
    parsePositiveInt(mergedNotes.booking_id ?? mergedNotes.bookingId)
    ?? parseBookingIdReference(paymentLinkEntity?.reference_id, true)
    ?? parseBookingIdReference(orderEntity?.receipt, false);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const eventInsert = await client.query<{ id: number }>(
      `INSERT INTO "razorpay_webhook_events" (
        "event_id", "event_name", "account_id",
        "razorpay_payment_id", "razorpay_order_id", "razorpay_refund_id",
        "razorpay_payment_link_id", "razorpay_subscription_id", "payload"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      ON CONFLICT ("event_id") DO NOTHING
      RETURNING "id"`,
      [
        eventId,
        webhookPayload.event,
        accountId,
        paymentId,
        orderId,
        refundId,
        paymentLinkId,
        subscriptionId,
        JSON.stringify(webhookPayload),
      ],
    );

    if (eventId !== null && !eventInsert.rows[0]) {
      await client.query("COMMIT");
      return {
        status: "duplicate",
        event: webhookPayload.event,
        event_id: eventId,
        payment_id: null,
        razorpay_payment_id: paymentId,
        razorpay_order_id: orderId,
        razorpay_refund_id: refundId,
        razorpay_payment_link_id: paymentLinkId,
        razorpay_subscription_id: subscriptionId,
        booking_id: null,
        doctor_id: null,
        payment_status: null,
        subscription_status: null,
        booking_updated: false,
        subscription_updated: false,
      };
    }

    await acquireWebhookLocks(client, paymentId, orderId, paymentLinkId);

    const { row: existingPayment, fallbackOrderBookingId } = await findExistingPayment(
      client,
      paymentId,
      orderId,
      paymentLinkId,
    );

    const decision = buildEventDecision(
      webhookPayload.event,
      existingPayment,
      paymentEntity,
      orderEntity,
      refundEntity,
      paymentLinkEntity,
      refundId,
    );

    if (!decision.handled) {
      await client.query("COMMIT");
      return {
        status: "ignored",
        event: webhookPayload.event,
        event_id: eventId,
        payment_id: existingPayment?.id ?? null,
        razorpay_payment_id: paymentId,
        razorpay_order_id: orderId,
        razorpay_refund_id: refundId,
        razorpay_payment_link_id: paymentLinkId,
        razorpay_subscription_id: subscriptionId,
        booking_id: existingPayment?.booking_id ?? fallbackOrderBookingId,
        doctor_id: existingPayment?.doctor_id ?? null,
        payment_status: existingPayment?.status ?? null,
        subscription_status: null,
        booking_updated: false,
        subscription_updated: false,
      };
    }

    let resolvedDoctorId: number | null = existingPayment?.doctor_id ?? null;
    let subscriptionStatus: string | null = null;
    let subscriptionUpdated = false;

    if (SUBSCRIPTION_EVENTS.has(webhookPayload.event) && subscriptionEntity) {
      const subResult = await applyRazorpaySubscriptionWebhook(
        client,
        webhookPayload.event,
        subscriptionEntity,
        webhookPayload,
      );
      resolvedDoctorId = subResult.doctorId ?? resolvedDoctorId;
      subscriptionStatus = subResult.subscriptionStatus;
      subscriptionUpdated = subResult.updated;
    } else if (subscriptionId && resolvedDoctorId === null) {
      const subLookup = await client.query<{ doctor_id: number }>(
        `SELECT "doctor_id" FROM "doctor_subscriptions" WHERE "razorpay_subscription_id" = $1 LIMIT 1`,
        [subscriptionId],
      );
      resolvedDoctorId = subLookup.rows[0]?.doctor_id ?? null;
    }

    const effectiveOrderId = orderId ?? existingPayment?.razorpay_order_id ?? null;
    const effectivePaymentLinkId = paymentLinkId ?? existingPayment?.razorpay_payment_link_id ?? null;
    const effectiveSubscriptionId = subscriptionId ?? existingPayment?.razorpay_subscription_id ?? null;
    const knownBookingId = existingPayment?.booking_id ?? fallbackOrderBookingId;

    const matchedBooking = decision.bookingPaymentStatus
      ? await lockMatchingBooking(
          client,
          knownBookingId,
          effectiveOrderId,
          candidateBookingId,
        )
      : null;
    const resolvedBookingId = matchedBooking?.id ?? null;

    let savedPaymentId: number | null = existingPayment?.id ?? null;
    if (
      decision.paymentStatus !== null
      && (Boolean(existingPayment) || Boolean(paymentId) || Boolean(effectiveOrderId) || Boolean(effectivePaymentLinkId))
    ) {
      const currency =
        asNonEmptyString(paymentEntity?.currency)
        ?? asNonEmptyString(orderEntity?.currency)
        ?? asNonEmptyString(refundEntity?.currency)
        ?? asNonEmptyString(paymentLinkEntity?.currency)
        ?? existingPayment?.currency
        ?? "INR";
      const method = asNonEmptyString(paymentEntity?.method) ?? existingPayment?.method ?? null;
      const email =
        asNonEmptyString(paymentEntity?.email)
        ?? asNonEmptyString(paymentLinkEntity?.customer?.email)
        ?? existingPayment?.email
        ?? null;
      const contact =
        asContactString(paymentEntity?.contact)
        ?? asContactString(paymentLinkEntity?.customer?.contact)
        ?? existingPayment?.contact
        ?? null;
      const shouldRecordFailureDetails =
        decision.paymentStatus === "failed" || webhookPayload.event === "refund.failed";
      const errorCode = shouldRecordFailureDetails
        ? (asNonEmptyString(paymentEntity?.error_code)
          ?? asNonEmptyString(refundEntity?.error_code)
          ?? existingPayment?.error_code
          ?? null)
        : (decision.paymentStatus === "captured" ? null : existingPayment?.error_code ?? null);
      const errorDescription = shouldRecordFailureDetails
        ? (asNonEmptyString(paymentEntity?.error_description)
          ?? asNonEmptyString(refundEntity?.error_description)
          ?? existingPayment?.error_description
          ?? null)
        : (decision.paymentStatus === "captured" ? null : existingPayment?.error_description ?? null);
      const effectiveNotes = {
        ...normalizeNotes(existingPayment?.notes),
        ...mergedNotes,
      };

      if (existingPayment) {
        const updatedPayment = await client.query<{ id: number }>(
          `UPDATE "payments"
           SET "booking_id" = COALESCE($1, "booking_id"),
               "doctor_id" = COALESCE($2, "doctor_id"),
               "razorpay_payment_id" = COALESCE($3, "razorpay_payment_id"),
               "razorpay_order_id" = COALESCE($4, "razorpay_order_id"),
               "razorpay_payment_link_id" = COALESCE($5, "razorpay_payment_link_id"),
               "razorpay_subscription_id" = COALESCE($6, "razorpay_subscription_id"),
               "razorpay_refund_id" = COALESCE($7, "razorpay_refund_id"),
               "event" = $8,
               "status" = $9,
               "amount" = $10,
               "amount_refunded" = $11,
               "currency" = $12,
               "method" = COALESCE($13, "method"),
               "email" = COALESCE($14, "email"),
               "contact" = COALESCE($15, "contact"),
               "error_code" = $16,
               "error_description" = $17,
               "notes" = $18::jsonb,
               "raw_payload" = $19::jsonb,
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "id" = $20
           RETURNING "id"`,
          [
            resolvedBookingId,
            resolvedDoctorId,
            paymentId,
            effectiveOrderId,
            effectivePaymentLinkId,
            effectiveSubscriptionId,
            refundId,
            webhookPayload.event,
            decision.paymentStatus,
            decision.amount,
            decision.amountRefunded,
            currency,
            method,
            email,
            contact,
            errorCode,
            errorDescription,
            JSON.stringify(effectiveNotes),
            JSON.stringify(webhookPayload),
            existingPayment.id,
          ],
        );
        savedPaymentId = updatedPayment.rows[0]?.id ?? existingPayment.id;
      } else {
        const insertedPayment = await client.query<{ id: number }>(
          `INSERT INTO "payments" (
            "booking_id", "doctor_id", "razorpay_payment_id", "razorpay_order_id",
            "razorpay_payment_link_id", "razorpay_subscription_id", "razorpay_refund_id",
            "event", "status", "amount", "amount_refunded", "currency", "method",
            "email", "contact", "error_code", "error_description", "notes",
            "raw_payload", "updated_at"
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
            $18::jsonb, $19::jsonb, CURRENT_TIMESTAMP
          )
          RETURNING "id"`,
          [
            resolvedBookingId,
            resolvedDoctorId,
            paymentId,
            effectiveOrderId,
            effectivePaymentLinkId,
            effectiveSubscriptionId,
            refundId,
            webhookPayload.event,
            decision.paymentStatus,
            decision.amount,
            decision.amountRefunded,
            currency,
            method,
            email,
            contact,
            errorCode,
            errorDescription,
            JSON.stringify(effectiveNotes),
            JSON.stringify(webhookPayload),
          ],
        );
        savedPaymentId = insertedPayment.rows[0]?.id ?? null;
      }
    }

    let bookingUpdated = false;
    if (matchedBooking && decision.bookingPaymentStatus) {
      const bookingNext = resolveNextBookingPaymentState(
        matchedBooking.payment_status,
        matchedBooking.status,
        decision.bookingPaymentStatus,
      );
      const nextOrderId = matchedBooking.razorpay_order_id ?? effectiveOrderId;
      const shouldSetPaymentId =
        bookingNext.changed
        || !matchedBooking.razorpay_payment_id;
      const nextPaymentId = shouldSetPaymentId
        ? (paymentId ?? matchedBooking.razorpay_payment_id)
        : matchedBooking.razorpay_payment_id;

      const metadataUpdated =
        nextOrderId !== matchedBooking.razorpay_order_id
        || nextPaymentId !== matchedBooking.razorpay_payment_id;

      if (bookingNext.changed || metadataUpdated) {
        await client.query(
          `UPDATE "bookings"
           SET "status" = $1,
               "payment_status" = $2,
               "razorpay_order_id" = $3,
               "razorpay_payment_id" = $4
           WHERE "id" = $5`,
          [
            bookingNext.status,
            bookingNext.paymentStatus,
            nextOrderId,
            nextPaymentId,
            matchedBooking.id,
          ],
        );
        bookingUpdated = true;
      }
    }

    await client.query("COMMIT");
    return {
      status: "processed",
      event: webhookPayload.event,
      event_id: eventId,
      payment_id: savedPaymentId,
      razorpay_payment_id: paymentId,
      razorpay_order_id: effectiveOrderId,
      razorpay_refund_id: refundId,
      razorpay_payment_link_id: effectivePaymentLinkId,
      razorpay_subscription_id: effectiveSubscriptionId,
      booking_id: resolvedBookingId,
      doctor_id: resolvedDoctorId,
      payment_status: decision.paymentStatus ?? existingPayment?.status ?? null,
      subscription_status: subscriptionStatus,
      booking_updated: bookingUpdated,
      subscription_updated: subscriptionUpdated,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
