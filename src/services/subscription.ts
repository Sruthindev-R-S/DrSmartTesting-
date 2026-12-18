import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import { razorpayGateway, verifyRazorpaySignature } from "../config/razorpay.js";

export type SubscriptionPlanCode = "monthly" | "yearly";

export interface SubscriptionPlanDefinition {
  code: SubscriptionPlanCode;
  name: string;
  description: string;
  period: "monthly" | "yearly";
  interval: 1;
  amount: number;
  amount_inr: number;
  currency: "INR";
  default_total_count: number;
  env_var: "RAZORPAY_MONTHLY_PLAN_ID" | "RAZORPAY_YEARLY_PLAN_ID";
}

export interface SubscriptionPlanSummary {
  code: SubscriptionPlanCode;
  name: string;
  description: string;
  period: "monthly" | "yearly";
  interval: number;
  amount: number;
  amount_inr: number;
  currency: string;
  default_total_count: number;
  razorpay_plan_id: string | null;
}

export interface DoctorSubscriptionRow {
  id: number;
  doctor_id: number;
  plan_code: string;
  razorpay_subscription_id: string;
  razorpay_plan_id: string;
  razorpay_customer_id: string | null;
  status: string;
  short_url: string | null;
  total_count: number;
  paid_count: number;
  remaining_count: number | null;
  current_start: Date | null;
  current_end: Date | null;
  charge_at: Date | null;
  ended_at: Date | null;
  cancel_at_cycle_end: boolean;
  notes: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface RazorpaySubscriptionEntity {
  id?: string;
  entity?: string;
  plan_id?: string;
  customer_id?: string | null;
  status?: string;
  current_start?: number | null;
  current_end?: number | null;
  ended_at?: number | null;
  charge_at?: number | null;
  total_count?: number | string;
  paid_count?: number | string;
  remaining_count?: number | string | null;
  short_url?: string | null;
  notes?: unknown;
  [key: string]: unknown;
}

export class SubscriptionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionValidationError";
  }
}

export class SubscriptionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionNotFoundError";
  }
}

export class SubscriptionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionConflictError";
  }
}

export const DOCTOR_SUBSCRIPTION_PLANS: Record<SubscriptionPlanCode, SubscriptionPlanDefinition> = {
  monthly: {
    code: "monthly",
    name: "Monthly Plan",
    description: "DrSmart Monthly Doctor Subscription (INR 699/month)",
    period: "monthly",
    interval: 1,
    amount: 69900,
    amount_inr: 699,
    currency: "INR",
    default_total_count: 12,
    env_var: "RAZORPAY_MONTHLY_PLAN_ID",
  },
  yearly: {
    code: "yearly",
    name: "Yearly Plan",
    description: "DrSmart Yearly Doctor Subscription (INR 8099/year)",
    period: "yearly",
    interval: 1,
    amount: 809900,
    amount_inr: 8099,
    currency: "INR",
    default_total_count: 10,
    env_var: "RAZORPAY_YEARLY_PLAN_ID",
  },
};

const BLOCKING_SUBSCRIPTION_STATUSES = new Set([
  "authenticated",
  "active",
  "pending",
  "paused",
]);

const ACTIVE_ACCESS_STATUSES = new Set(["active", "authenticated"]);

const SUBSCRIPTION_STATUS_RANK: Record<string, number> = {
  created: 1,
  authenticated: 2,
  active: 3,
  pending: 3,
  paused: 3,
  halted: 4,
  cancelled: 5,
  completed: 5,
  expired: 5,
};

const inFlightPlanCreation = new Map<SubscriptionPlanCode, Promise<string>>();

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function normalizeNotes(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const truncated = Math.trunc(value);
    return Number.isSafeInteger(truncated) && truncated >= 0 ? truncated : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parsePositiveInt(value: unknown): number | null {
  const parsed = parseNonNegativeInt(value);
  return parsed !== null && parsed >= 1 ? parsed : null;
}

export function unixSecondsToDate(value: unknown): Date | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(Math.trunc(value) * 1000);
}

export function parseSubscriptionPlanCode(value: unknown): SubscriptionPlanCode {
  if (typeof value !== "string") {
    throw new SubscriptionValidationError("plan must be 'monthly' or 'yearly'");
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "monthly" || normalized === "yearly") {
    return normalized;
  }
  throw new SubscriptionValidationError("plan must be 'monthly' or 'yearly'");
}

function getConfiguredPlanId(planCode: SubscriptionPlanCode): string | null {
  const envVar = DOCTOR_SUBSCRIPTION_PLANS[planCode].env_var;
  return asNonEmptyString(process.env[envVar]);
}

function formatPlanSummary(
  def: SubscriptionPlanDefinition,
  dbRazorpayPlanId: string | null,
): SubscriptionPlanSummary {
  return {
    code: def.code,
    name: def.name,
    description: def.description,
    period: def.period,
    interval: def.interval,
    amount: def.amount,
    amount_inr: def.amount_inr,
    currency: def.currency,
    default_total_count: def.default_total_count,
    razorpay_plan_id: getConfiguredPlanId(def.code) ?? dbRazorpayPlanId ?? null,
  };
}

/**
 * Ensures the 699 monthly and 8099 yearly plans exist in subscription_plans without clobbering stored Razorpay IDs.
 */
export async function ensureSubscriptionPlansSeeded(): Promise<void> {
  for (const def of Object.values(DOCTOR_SUBSCRIPTION_PLANS)) {
    const envPlanId = getConfiguredPlanId(def.code);
    await pool.query(
      `INSERT INTO "subscription_plans" (
         "code", "name", "description", "period", "interval", "amount",
         "currency", "total_count", "razorpay_plan_id", "active", "updated_at"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, CURRENT_TIMESTAMP)
       ON CONFLICT ("code") DO UPDATE
       SET "name" = EXCLUDED."name",
           "description" = EXCLUDED."description",
           "period" = EXCLUDED."period",
           "interval" = EXCLUDED."interval",
           "amount" = EXCLUDED."amount",
           "currency" = EXCLUDED."currency",
           "total_count" = EXCLUDED."total_count",
           "razorpay_plan_id" = COALESCE(EXCLUDED."razorpay_plan_id", "subscription_plans"."razorpay_plan_id"),
           "active" = true,
           "updated_at" = CURRENT_TIMESTAMP`,
      [
        def.code,
        def.name,
        def.description,
        def.period,
        def.interval,
        def.amount,
        def.currency,
        def.default_total_count,
        envPlanId,
      ],
    );
  }
}

/**
 * Lists all active doctor subscription plans (INR 699 monthly, INR 8099 yearly).
 */
export async function listSubscriptionPlans(): Promise<SubscriptionPlanSummary[]> {
  await ensureSubscriptionPlansSeeded();
  const result = await pool.query<{ code: string; razorpay_plan_id: string | null }>(
    `SELECT "code", "razorpay_plan_id"
     FROM "subscription_plans"
     WHERE "active" = true`,
  );

  const dbPlanIds = new Map(result.rows.map((row) => [row.code, row.razorpay_plan_id]));
  return (["monthly", "yearly"] as const).map((code) =>
    formatPlanSummary(DOCTOR_SUBSCRIPTION_PLANS[code], dbPlanIds.get(code) ?? null),
  );
}

/**
 * Returns the Razorpay Plan ID for a plan code, reading env/DB first and auto-creating via Razorpay Plans API if missing.
 */
export async function resolveRazorpayPlanId(planCode: SubscriptionPlanCode): Promise<string> {
  await ensureSubscriptionPlansSeeded();

  const configured = getConfiguredPlanId(planCode);
  if (configured) {
    return configured;
  }

  const existingResult = await pool.query<{ razorpay_plan_id: string | null }>(
    `SELECT "razorpay_plan_id"
     FROM "subscription_plans"
     WHERE "code" = $1
     LIMIT 1`,
    [planCode],
  );
  const existingPlanId = asNonEmptyString(existingResult.rows[0]?.razorpay_plan_id);
  if (existingPlanId) {
    return existingPlanId;
  }

  const inFlight = inFlightPlanCreation.get(planCode);
  if (inFlight) {
    return inFlight;
  }

  const createPromise = (async () => {
    const def = DOCTOR_SUBSCRIPTION_PLANS[planCode];
    const razorpay = razorpayGateway.getClient();
    const createdPlan = await razorpay.plans.create({
      period: def.period,
      interval: def.interval,
      item: {
        name: def.name,
        amount: def.amount,
        currency: def.currency,
        description: def.description,
      },
      notes: {
        plan_code: def.code,
        amount_inr: def.amount_inr,
      },
    });

    const savedResult = await pool.query<{ razorpay_plan_id: string }>(
      `UPDATE "subscription_plans"
       SET "razorpay_plan_id" = COALESCE("razorpay_plan_id", $1),
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "code" = $2
       RETURNING "razorpay_plan_id"`,
      [createdPlan.id, planCode],
    );
    return savedResult.rows[0]?.razorpay_plan_id ?? createdPlan.id;
  })().finally(() => {
    inFlightPlanCreation.delete(planCode);
  });

  inFlightPlanCreation.set(planCode, createPromise);
  return createPromise;
}

/**
 * Syncs both monthly (699) and yearly (8099) plans to Razorpay and persists their Plan IDs.
 */
export async function syncSubscriptionPlans(): Promise<SubscriptionPlanSummary[]> {
  await resolveRazorpayPlanId("monthly");
  await resolveRazorpayPlanId("yearly");
  return listSubscriptionPlans();
}

export async function syncDoctorSubscriptionSummary(
  client: PoolClient,
  doctorId: number,
): Promise<void> {
  const latestPreferred = await client.query<{
    plan_code: string;
    status: string;
    current_end: Date | null;
  }>(
    `SELECT "plan_code", "status", "current_end"
     FROM "doctor_subscriptions"
     WHERE "doctor_id" = $1
     ORDER BY
       CASE
         WHEN "status" IN ('active', 'authenticated', 'pending', 'paused') THEN 0
         WHEN "status" = 'halted' THEN 1
         ELSE 2
       END ASC,
       "id" DESC
     LIMIT 1`,
    [doctorId],
  );

  const chosen = latestPreferred.rows[0];
  if (!chosen) {
    await client.query(
      `UPDATE "Doctor"
       SET "subscription_status" = 'inactive',
           "subscription_plan" = NULL,
           "subscription_expires_at" = NULL
       WHERE "id" = $1`,
      [doctorId],
    );
    return;
  }

  await client.query(
    `UPDATE "Doctor"
     SET "subscription_status" = $1,
         "subscription_plan" = $2,
         "subscription_expires_at" = $3
     WHERE "id" = $4`,
    [chosen.status, chosen.plan_code, chosen.current_end, doctorId],
  );
}

function resolveNextSubscriptionStatus(
  currentStatus: string | null,
  incomingStatus: string,
  eventName: string,
): string {
  if (!currentStatus) return incomingStatus;
  if (eventName === "subscription.resumed" && currentStatus === "paused") {
    return incomingStatus;
  }
  if (currentStatus === "cancelled" || currentStatus === "completed" || currentStatus === "expired") {
    return currentStatus;
  }

  const currentRank = SUBSCRIPTION_STATUS_RANK[currentStatus] ?? 0;
  const incomingRank = SUBSCRIPTION_STATUS_RANK[incomingStatus] ?? 0;

  if (incomingStatus === "authenticated" && currentRank >= (SUBSCRIPTION_STATUS_RANK.active ?? 3)) {
    return currentStatus;
  }
  if (incomingRank < currentRank) {
    return currentStatus;
  }
  return incomingStatus;
}

/**
 * Creates a Razorpay Subscription for a doctor on the 699 monthly or 8099 yearly plan.
 */
export async function createDoctorSubscription(
  doctorId: number,
  rawPlanCode: unknown,
  options: { totalCount?: unknown; customerNotify?: unknown } = {},
) {
  const planCode = parseSubscriptionPlanCode(rawPlanCode);
  const planDef = DOCTOR_SUBSCRIPTION_PLANS[planCode];

  let totalCount = planDef.default_total_count;
  if (options.totalCount !== undefined) {
    if (
      typeof options.totalCount !== "number"
      || !Number.isInteger(options.totalCount)
      || options.totalCount < 1
      || options.totalCount > 120
    ) {
      throw new SubscriptionValidationError("total_count must be an integer between 1 and 120");
    }
    totalCount = options.totalCount;
  }

  let customerNotify = true;
  if (options.customerNotify !== undefined) {
    if (typeof options.customerNotify !== "boolean") {
      throw new SubscriptionValidationError("customer_notify must be a boolean");
    }
    customerNotify = options.customerNotify;
  }

  const doctorResult = await pool.query<{
    id: number;
    name: string;
    email: string;
    phone_number: string;
  }>(
    `SELECT "id", "name", "email", "phone_number"
     FROM "Doctor"
     WHERE "id" = $1
     LIMIT 1`,
    [doctorId],
  );
  const doctor = doctorResult.rows[0];
  if (!doctor) {
    throw new SubscriptionNotFoundError("Doctor not found");
  }

  const existingBlocking = await pool.query<{ id: number; status: string }>(
    `SELECT "id", "status"
     FROM "doctor_subscriptions"
     WHERE "doctor_id" = $1 AND "status" = ANY($2::text[])
     LIMIT 1`,
    [doctorId, [...BLOCKING_SUBSCRIPTION_STATUSES]],
  );
  if (existingBlocking.rows[0]) {
    throw new SubscriptionConflictError("Doctor already has an active or pending subscription");
  }

  const razorpayPlanId = await resolveRazorpayPlanId(planCode);
  const razorpay = razorpayGateway.getClient();
  const { keyId } = razorpayGateway.getCredentials();

  const created = await razorpay.subscriptions.create({
    plan_id: razorpayPlanId,
    total_count: totalCount,
    customer_notify: customerNotify ? 1 : 0,
    notify_info: {
      notify_email: doctor.email,
      notify_phone: doctor.phone_number,
    },
    notes: {
      doctor_id: String(doctor.id),
      plan_code: planDef.code,
    },
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`doctor:subscription:${doctorId}`]);

    const raceCheck = await client.query<{ id: number }>(
      `SELECT "id"
       FROM "doctor_subscriptions"
       WHERE "doctor_id" = $1 AND "status" = ANY($2::text[])
       LIMIT 1`,
      [doctorId, [...BLOCKING_SUBSCRIPTION_STATUSES]],
    );
    if (raceCheck.rows[0]) {
      throw new SubscriptionConflictError("Doctor already has an active or pending subscription");
    }

    const inserted = await client.query<DoctorSubscriptionRow>(
      `INSERT INTO "doctor_subscriptions" (
         "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
         "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
         "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
         "cancel_at_cycle_end", "notes", "raw_payload", "updated_at"
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, false,
         $15::jsonb, $16::jsonb, CURRENT_TIMESTAMP
       )
       RETURNING "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
                 "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
                 "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
                 "cancel_at_cycle_end", "notes", "created_at", "updated_at"`,
      [
        doctorId,
        planDef.code,
        created.id,
        razorpayPlanId,
        asNonEmptyString(created.customer_id),
        asNonEmptyString(created.status) ?? "created",
        asNonEmptyString(created.short_url),
        parsePositiveInt(created.total_count) ?? totalCount,
        parseNonNegativeInt(created.paid_count) ?? 0,
        parseNonNegativeInt(created.remaining_count) ?? totalCount,
        unixSecondsToDate(created.current_start),
        unixSecondsToDate(created.current_end),
        unixSecondsToDate(created.charge_at),
        unixSecondsToDate(created.ended_at),
        JSON.stringify(normalizeNotes(created.notes)),
        JSON.stringify(created),
      ],
    );

    await syncDoctorSubscriptionSummary(client, doctorId);
    await client.query("COMMIT");

    const subscription = inserted.rows[0];
    return {
      plan: formatPlanSummary(planDef, razorpayPlanId),
      subscription,
      checkout: {
        key_id: keyId,
        subscription_id: subscription.razorpay_subscription_id,
        short_url: subscription.short_url,
        plan_code: planDef.code,
        amount: planDef.amount,
        amount_inr: planDef.amount_inr,
        currency: planDef.currency,
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Returns the authenticated doctor's subscription status and subscription records.
 */
export async function getDoctorSubscriptionSummary(doctorId: number) {
  const doctorResult = await pool.query<{
    id: number;
    subscription_status: string;
    subscription_plan: string | null;
    subscription_expires_at: Date | null;
  }>(
    `SELECT "id", "subscription_status", "subscription_plan", "subscription_expires_at"
     FROM "Doctor"
     WHERE "id" = $1
     LIMIT 1`,
    [doctorId],
  );
  const doctor = doctorResult.rows[0];
  if (!doctor) {
    throw new SubscriptionNotFoundError("Doctor not found");
  }

  const subsResult = await pool.query<DoctorSubscriptionRow>(
    `SELECT "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
            "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
            "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
            "cancel_at_cycle_end", "notes", "created_at", "updated_at"
     FROM "doctor_subscriptions"
     WHERE "doctor_id" = $1
     ORDER BY "id" DESC`,
    [doctorId],
  );

  const currentSubscription =
    subsResult.rows.find((row) => BLOCKING_SUBSCRIPTION_STATUSES.has(row.status))
    ?? subsResult.rows[0]
    ?? null;

  return {
    subscription_status: doctor.subscription_status,
    subscription_plan: doctor.subscription_plan,
    subscription_expires_at: doctor.subscription_expires_at,
    active: ACTIVE_ACCESS_STATUSES.has(doctor.subscription_status),
    current_subscription: currentSubscription,
    subscriptions: subsResult.rows,
  };
}

/**
 * Cancels the doctor's subscription (at cycle end by default, or immediately when cancelAtCycleEnd is false).
 */
export async function cancelDoctorSubscription(
  doctorId: number,
  options: { subscriptionId?: unknown; cancelAtCycleEnd?: unknown } = {},
) {
  let targetRazorpaySubId: string | null = null;
  if (options.subscriptionId !== undefined) {
    if (typeof options.subscriptionId !== "string" || !options.subscriptionId.trim()) {
      throw new SubscriptionValidationError("subscription_id must be a non-empty string");
    }
    targetRazorpaySubId = options.subscriptionId.trim();
  }

  let cancelAtCycleEnd = true;
  if (options.cancelAtCycleEnd !== undefined) {
    if (typeof options.cancelAtCycleEnd !== "boolean") {
      throw new SubscriptionValidationError("cancel_at_cycle_end must be a boolean");
    }
    cancelAtCycleEnd = options.cancelAtCycleEnd;
  }

  const lookupQuery = targetRazorpaySubId
    ? await pool.query<DoctorSubscriptionRow>(
        `SELECT "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
                "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
                "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
                "cancel_at_cycle_end", "notes", "created_at", "updated_at"
         FROM "doctor_subscriptions"
         WHERE "doctor_id" = $1 AND "razorpay_subscription_id" = $2
         LIMIT 1`,
        [doctorId, targetRazorpaySubId],
      )
    : await pool.query<DoctorSubscriptionRow>(
        `SELECT "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
                "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
                "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
                "cancel_at_cycle_end", "notes", "created_at", "updated_at"
         FROM "doctor_subscriptions"
         WHERE "doctor_id" = $1 AND "status" = ANY($2::text[])
         ORDER BY "id" DESC
         LIMIT 1`,
        [doctorId, ["created", ...BLOCKING_SUBSCRIPTION_STATUSES]],
      );

  const sub = lookupQuery.rows[0];
  if (!sub) {
    throw new SubscriptionNotFoundError("No cancellable subscription found");
  }
  if (sub.status === "cancelled" || sub.status === "completed" || sub.status === "expired") {
    throw new SubscriptionConflictError("Subscription is already ended");
  }

  let nextStatus = "cancelled";
  let endedAt: Date | null = new Date();
  let currentEnd = sub.current_end;
  let effectiveCancelAtCycleEnd = false;
  let rawPayload: Record<string, unknown> | null = null;

  if (sub.status !== "created") {
    const razorpay = razorpayGateway.getClient();
    const cancelled = await razorpay.subscriptions.cancel(
      sub.razorpay_subscription_id,
      cancelAtCycleEnd ? 1 : 0,
    );
    nextStatus = asNonEmptyString(cancelled.status) ?? (cancelAtCycleEnd ? sub.status : "cancelled");
    endedAt = unixSecondsToDate(cancelled.ended_at) ?? (nextStatus === "cancelled" ? new Date() : null);
    currentEnd = unixSecondsToDate(cancelled.current_end) ?? currentEnd;
    effectiveCancelAtCycleEnd = cancelAtCycleEnd && nextStatus !== "cancelled";
    rawPayload = cancelled as unknown as Record<string, unknown>;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`doctor:subscription:${doctorId}`]);

    const updated = await client.query<DoctorSubscriptionRow>(
      `UPDATE "doctor_subscriptions"
       SET "status" = $1,
           "ended_at" = COALESCE($2, "ended_at"),
           "current_end" = COALESCE($3, "current_end"),
           "cancel_at_cycle_end" = $4,
           "raw_payload" = COALESCE($5::jsonb, "raw_payload"),
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "id" = $6
       RETURNING "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
                 "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
                 "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
                 "cancel_at_cycle_end", "notes", "created_at", "updated_at"`,
      [
        nextStatus,
        endedAt,
        currentEnd,
        effectiveCancelAtCycleEnd,
        rawPayload ? JSON.stringify(rawPayload) : null,
        sub.id,
      ],
    );

    await syncDoctorSubscriptionSummary(client, doctorId);
    await client.query("COMMIT");

    return {
      subscription: updated.rows[0],
      cancel_at_cycle_end: effectiveCancelAtCycleEnd,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Verifies Razorpay Checkout signature (razorpay_payment_id|razorpay_subscription_id) for a doctor's subscription.
 */
export async function verifyDoctorSubscriptionPayment(
  doctorId: number,
  params: {
    razorpayPaymentId: unknown;
    razorpaySubscriptionId: unknown;
    razorpaySignature: unknown;
  },
) {
  const paymentId = asNonEmptyString(params.razorpayPaymentId);
  const subscriptionId = asNonEmptyString(params.razorpaySubscriptionId);
  const signature = asNonEmptyString(params.razorpaySignature);

  if (!paymentId || !subscriptionId || !signature) {
    throw new SubscriptionValidationError(
      "razorpay_payment_id, razorpay_subscription_id, and razorpay_signature are required",
    );
  }

  const { keySecret } = razorpayGateway.getCredentials();
  const payload = `${paymentId}|${subscriptionId}`;
  if (!verifyRazorpaySignature(payload, signature, keySecret)) {
    throw new SubscriptionValidationError("Invalid Razorpay subscription signature");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`razorpay:sub:${subscriptionId}`]);

    const subResult = await client.query<DoctorSubscriptionRow>(
      `SELECT "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
              "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
              "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
              "cancel_at_cycle_end", "notes", "created_at", "updated_at"
       FROM "doctor_subscriptions"
       WHERE "razorpay_subscription_id" = $1
       LIMIT 1
       FOR UPDATE`,
      [subscriptionId],
    );
    const sub = subResult.rows[0];
    if (!sub || sub.doctor_id !== doctorId) {
      throw new SubscriptionNotFoundError("Subscription not found");
    }

    await client.query(`SELECT "id" FROM "Doctor" WHERE "id" = $1 LIMIT 1 FOR UPDATE`, [doctorId]);

    let updatedSub = sub;
    if (sub.status === "created") {
      const updatedResult = await client.query<DoctorSubscriptionRow>(
        `UPDATE "doctor_subscriptions"
         SET "status" = 'authenticated',
             "updated_at" = CURRENT_TIMESTAMP
         WHERE "id" = $1
         RETURNING "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
                   "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
                   "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
                   "cancel_at_cycle_end", "notes", "created_at", "updated_at"`,
        [sub.id],
      );
      updatedSub = updatedResult.rows[0] ?? sub;
    }

    await syncDoctorSubscriptionSummary(client, doctorId);
    await client.query("COMMIT");

    return {
      verified: true,
      razorpay_payment_id: paymentId,
      subscription: updatedSub,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Applies a Razorpay subscription.* webhook entity update inside an existing webhook transaction.
 */
export async function applyRazorpaySubscriptionWebhook(
  client: PoolClient,
  eventName: string,
  subscriptionEntity: RazorpaySubscriptionEntity,
  rawWebhookPayload: unknown,
): Promise<{
  doctorId: number | null;
  planCode: string | null;
  subscriptionStatus: string | null;
  updated: boolean;
}> {
  const razorpaySubId = asNonEmptyString(subscriptionEntity.id);
  if (!razorpaySubId) {
    return { doctorId: null, planCode: null, subscriptionStatus: null, updated: false };
  }

  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`razorpay:sub:${razorpaySubId}`]);

  const existingResult = await client.query<DoctorSubscriptionRow>(
    `SELECT "id", "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
            "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
            "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
            "cancel_at_cycle_end", "notes", "created_at", "updated_at"
     FROM "doctor_subscriptions"
     WHERE "razorpay_subscription_id" = $1
     LIMIT 1
     FOR UPDATE`,
    [razorpaySubId],
  );
  const existing = existingResult.rows[0] ?? null;

  const notes = normalizeNotes(subscriptionEntity.notes);
  const razorpayPlanId = asNonEmptyString(subscriptionEntity.plan_id) ?? existing?.razorpay_plan_id ?? null;

  let doctorId: number | null = existing?.doctor_id ?? null;
  if (doctorId === null) {
    const candidateDoctorId = parsePositiveInt(notes.doctor_id ?? notes.doctorId);
    if (candidateDoctorId !== null) {
      const doctorCheck = await client.query<{ id: number }>(
        `SELECT "id" FROM "Doctor" WHERE "id" = $1 LIMIT 1 FOR UPDATE`,
        [candidateDoctorId],
      );
      doctorId = doctorCheck.rows[0]?.id ?? null;
    }
  } else {
    await client.query(`SELECT "id" FROM "Doctor" WHERE "id" = $1 LIMIT 1 FOR UPDATE`, [doctorId]);
  }

  let planCode: string | null = existing?.plan_code ?? null;
  if (planCode === null) {
    const notePlan = asNonEmptyString(notes.plan_code ?? notes.planCode)?.toLowerCase();
    if (notePlan === "monthly" || notePlan === "yearly") {
      planCode = notePlan;
    } else if (razorpayPlanId) {
      const byPlanId = await client.query<{ code: string }>(
        `SELECT "code" FROM "subscription_plans" WHERE "razorpay_plan_id" = $1 LIMIT 1`,
        [razorpayPlanId],
      );
      planCode = byPlanId.rows[0]?.code ?? null;
    }
  }

  if (doctorId === null || planCode === null || !razorpayPlanId) {
    return { doctorId, planCode, subscriptionStatus: existing?.status ?? null, updated: false };
  }

  const fallbackStatusByEvent: Record<string, string> = {
    "subscription.authenticated": "authenticated",
    "subscription.activated": "active",
    "subscription.charged": "active",
    "subscription.pending": "pending",
    "subscription.halted": "halted",
    "subscription.cancelled": "cancelled",
    "subscription.completed": "completed",
    "subscription.paused": "paused",
    "subscription.resumed": "active",
  };

  const incomingStatus =
    asNonEmptyString(subscriptionEntity.status)
    ?? fallbackStatusByEvent[eventName]
    ?? existing?.status
    ?? "created";
  const nextStatus = resolveNextSubscriptionStatus(existing?.status ?? null, incomingStatus, eventName);

  const incomingPaidCount = parseNonNegativeInt(subscriptionEntity.paid_count);
  const nextPaidCount = Math.max(existing?.paid_count ?? 0, incomingPaidCount ?? 0);
  const isStalePaidCount =
    existing !== null
    && incomingPaidCount !== null
    && incomingPaidCount < existing.paid_count;

  const nextRemainingCount = isStalePaidCount
    ? existing.remaining_count
    : (parseNonNegativeInt(subscriptionEntity.remaining_count) ?? existing?.remaining_count ?? null);
  const nextCurrentStart = isStalePaidCount
    ? existing.current_start
    : (unixSecondsToDate(subscriptionEntity.current_start) ?? existing?.current_start ?? null);
  const nextCurrentEnd = isStalePaidCount
    ? existing.current_end
    : (unixSecondsToDate(subscriptionEntity.current_end) ?? existing?.current_end ?? null);
  const nextChargeAt = isStalePaidCount
    ? existing.charge_at
    : (unixSecondsToDate(subscriptionEntity.charge_at) ?? existing?.charge_at ?? null);
  const nextEndedAt = unixSecondsToDate(subscriptionEntity.ended_at) ?? existing?.ended_at ?? null;
  const nextCustomerId = asNonEmptyString(subscriptionEntity.customer_id) ?? existing?.razorpay_customer_id ?? null;
  const nextShortUrl = asNonEmptyString(subscriptionEntity.short_url) ?? existing?.short_url ?? null;
  const mergedNotes = { ...normalizeNotes(existing?.notes), ...notes };

  if (existing) {
    await client.query(
      `UPDATE "doctor_subscriptions"
       SET "razorpay_plan_id" = $1,
           "razorpay_customer_id" = COALESCE($2, "razorpay_customer_id"),
           "status" = $3,
           "short_url" = COALESCE($4, "short_url"),
           "paid_count" = $5,
           "remaining_count" = $6,
           "current_start" = $7,
           "current_end" = $8,
           "charge_at" = $9,
           "ended_at" = $10,
           "cancel_at_cycle_end" = CASE WHEN $3 IN ('cancelled', 'completed', 'expired') THEN false ELSE "cancel_at_cycle_end" END,
           "notes" = $11::jsonb,
           "raw_payload" = $12::jsonb,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "id" = $13`,
      [
        razorpayPlanId,
        nextCustomerId,
        nextStatus,
        nextShortUrl,
        nextPaidCount,
        nextRemainingCount,
        nextCurrentStart,
        nextCurrentEnd,
        nextChargeAt,
        nextEndedAt,
        JSON.stringify(mergedNotes),
        JSON.stringify(rawWebhookPayload),
        existing.id,
      ],
    );
  } else {
    const planDef = DOCTOR_SUBSCRIPTION_PLANS[planCode as SubscriptionPlanCode];
    const totalCount = parsePositiveInt(subscriptionEntity.total_count) ?? planDef?.default_total_count ?? 12;

    await client.query(
      `INSERT INTO "doctor_subscriptions" (
         "doctor_id", "plan_code", "razorpay_subscription_id", "razorpay_plan_id",
         "razorpay_customer_id", "status", "short_url", "total_count", "paid_count",
         "remaining_count", "current_start", "current_end", "charge_at", "ended_at",
         "cancel_at_cycle_end", "notes", "raw_payload", "updated_at"
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, false,
         $15::jsonb, $16::jsonb, CURRENT_TIMESTAMP
       )`,
      [
        doctorId,
        planCode,
        razorpaySubId,
        razorpayPlanId,
        nextCustomerId,
        nextStatus,
        nextShortUrl,
        totalCount,
        nextPaidCount,
        nextRemainingCount,
        nextCurrentStart,
        nextCurrentEnd,
        nextChargeAt,
        nextEndedAt,
        JSON.stringify(mergedNotes),
        JSON.stringify(rawWebhookPayload),
      ],
    );
  }

  await syncDoctorSubscriptionSummary(client, doctorId);
  return {
    doctorId,
    planCode,
    subscriptionStatus: nextStatus,
    updated: true,
  };
}
