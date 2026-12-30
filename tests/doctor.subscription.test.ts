import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, afterEach, describe, it, mock } from "node:test";
import express from "express";
import type { PoolClient } from "pg";
import Razorpay from "razorpay";
import prisma, { pool } from "../src/config/prisma.js";
import { razorpayGateway } from "../src/config/razorpay.js";
import { createAccessToken } from "../src/middleware/auth.js";
import drSubscriptionRoutes from "../src/routes/dr.subscription.js";
import razorpayWebhookRoutes from "../src/routes/razorpay.webhook.js";
import { processRazorpayWebhook } from "../src/services/razorpay.webhook.js";
import {
  DOCTOR_SUBSCRIPTION_PLANS,
  listSubscriptionPlans,
  resolveRazorpayPlanId,
} from "../src/services/subscription.js";

interface PlanRow {
  code: string;
  name: string;
  description: string;
  period: string;
  interval: number;
  amount: number;
  currency: string;
  total_count: number;
  razorpay_plan_id: string | null;
  active: boolean;
}

interface DoctorRow {
  id: number;
  name: string;
  email: string;
  phone_number: string;
  subscription_status: string;
  subscription_plan: string | null;
  subscription_expires_at: Date | null;
}

interface DoctorSubRow {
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
  raw_payload: unknown;
  created_at: Date;
  updated_at: Date;
}

interface PaymentRow {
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
}

function createSubscriptionTestDb(initialDoctors: DoctorRow[] = []) {
  const plans = new Map<string, PlanRow>();
  const doctors = new Map<number, DoctorRow>(initialDoctors.map((doc) => [doc.id, { ...doc }]));
  const subscriptions: DoctorSubRow[] = [];
  const payments: PaymentRow[] = [];
  const webhookEvents: Array<{ id: number; event_id: string | null; event_name: string }> = [];
  let nextSubId = 1;
  let nextPaymentId = 1;
  let nextEventId = 1;

  const handleQuery = async (text: string, values: unknown[] = []) => {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("pg_advisory_xact_lock")) {
      return { rows: [], rowCount: 0 };
    }

    if (text.includes('INSERT INTO "subscription_plans"')) {
      const code = values[0] as string;
      const existing = plans.get(code);
      plans.set(code, {
        code,
        name: values[1] as string,
        description: values[2] as string,
        period: values[3] as string,
        interval: values[4] as number,
        amount: values[5] as number,
        currency: values[6] as string,
        total_count: values[7] as number,
        razorpay_plan_id: (values[8] as string | null) ?? existing?.razorpay_plan_id ?? null,
        active: true,
      });
      return { rows: [], rowCount: 1 };
    }

    if (text.includes('FROM "subscription_plans"') && text.includes('WHERE "active" = true')) {
      return {
        rows: [...plans.values()]
          .filter((plan) => plan.active)
          .map((plan) => ({ code: plan.code, razorpay_plan_id: plan.razorpay_plan_id })),
      };
    }

    if (text.includes('FROM "subscription_plans"') && text.includes('WHERE "code" = $1')) {
      const plan = plans.get(values[0] as string);
      return { rows: plan ? [{ razorpay_plan_id: plan.razorpay_plan_id }] : [] };
    }

    if (text.includes('FROM "subscription_plans"') && text.includes('WHERE "razorpay_plan_id" = $1')) {
      const found = [...plans.values()].find((plan) => plan.razorpay_plan_id === values[0]);
      return { rows: found ? [{ code: found.code }] : [] };
    }

    if (text.includes('UPDATE "subscription_plans"')) {
      const planId = values[0] as string;
      const code = values[1] as string;
      const plan = plans.get(code);
      if (plan && !plan.razorpay_plan_id) {
        plan.razorpay_plan_id = planId;
      }
      return { rows: plan ? [{ razorpay_plan_id: plan.razorpay_plan_id }] : [] };
    }

    if (text.includes('FROM "Doctor"') && text.includes('WHERE "id" = $1')) {
      const doctor = doctors.get(values[0] as number);
      return { rows: doctor ? [{ ...doctor }] : [], rowCount: doctor ? 1 : 0 };
    }

    if (text.includes('UPDATE "Doctor"')) {
      const doctor = doctors.get(values[3] as number);
      if (doctor) {
        doctor.subscription_status = values[0] as string;
        doctor.subscription_plan = (values[1] as string | null) ?? null;
        doctor.subscription_expires_at = (values[2] as Date | null) ?? null;
      }
      return { rows: [], rowCount: doctor ? 1 : 0 };
    }

    if (text.includes('FROM "doctor_subscriptions"') && text.includes('CASE')) {
      const doctorId = values[0] as number;
      const rank = (status: string) =>
        ["active", "authenticated", "pending", "paused"].includes(status)
          ? 0
          : status === "halted"
            ? 1
            : 2;
      const ordered = subscriptions
        .filter((row) => row.doctor_id === doctorId)
        .sort((a, b) => rank(a.status) - rank(b.status) || b.id - a.id);
      const top = ordered[0];
      return {
        rows: top
          ? [{ plan_code: top.plan_code, status: top.status, current_end: top.current_end }]
          : [],
      };
    }

    if (text.includes('FROM "doctor_subscriptions"') && text.includes('WHERE "doctor_id" = $1 AND "status" = ANY')) {
      const doctorId = values[0] as number;
      const statuses = values[1] as string[];
      const matches = subscriptions
        .filter((row) => row.doctor_id === doctorId && statuses.includes(row.status))
        .sort((a, b) => b.id - a.id);
      return { rows: matches[0] ? [{ ...matches[0] }] : [] };
    }

    if (text.includes('FROM "doctor_subscriptions"') && text.includes('WHERE "doctor_id" = $1 AND "razorpay_subscription_id" = $2')) {
      const found = subscriptions.find(
        (row) => row.doctor_id === values[0] && row.razorpay_subscription_id === values[1],
      );
      return { rows: found ? [{ ...found }] : [] };
    }

    if (text.includes('FROM "doctor_subscriptions"') && text.includes('WHERE "doctor_id" = $1')) {
      const doctorId = values[0] as number;
      return {
        rows: subscriptions
          .filter((row) => row.doctor_id === doctorId)
          .sort((a, b) => b.id - a.id)
          .map((row) => ({ ...row })),
      };
    }

    if (text.includes('SELECT "doctor_id" FROM "doctor_subscriptions"') && text.includes('WHERE "razorpay_subscription_id" = $1')) {
      const found = subscriptions.find((row) => row.razorpay_subscription_id === values[0]);
      return { rows: found ? [{ doctor_id: found.doctor_id }] : [] };
    }

    if (text.includes('FROM "doctor_subscriptions"') && text.includes('WHERE "razorpay_subscription_id" = $1')) {
      const found = subscriptions.find((row) => row.razorpay_subscription_id === values[0]);
      return { rows: found ? [{ ...found }] : [] };
    }

    if (text.includes('INSERT INTO "doctor_subscriptions"')) {
      const now = new Date();
      const row: DoctorSubRow = {
        id: nextSubId++,
        doctor_id: values[0] as number,
        plan_code: values[1] as string,
        razorpay_subscription_id: values[2] as string,
        razorpay_plan_id: values[3] as string,
        razorpay_customer_id: (values[4] as string | null) ?? null,
        status: values[5] as string,
        short_url: (values[6] as string | null) ?? null,
        total_count: values[7] as number,
        paid_count: values[8] as number,
        remaining_count: (values[9] as number | null) ?? null,
        current_start: (values[10] as Date | null) ?? null,
        current_end: (values[11] as Date | null) ?? null,
        charge_at: (values[12] as Date | null) ?? null,
        ended_at: (values[13] as Date | null) ?? null,
        cancel_at_cycle_end: false,
        notes: JSON.parse(values[14] as string),
        raw_payload: JSON.parse(values[15] as string),
        created_at: now,
        updated_at: now,
      };
      subscriptions.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (text.includes('UPDATE "doctor_subscriptions"') && text.includes('SET "status" = \'authenticated\'')) {
      const row = subscriptions.find((item) => item.id === values[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = "authenticated";
      row.updated_at = new Date();
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (text.includes('UPDATE "doctor_subscriptions"') && text.includes('"cancel_at_cycle_end" = $4')) {
      const row = subscriptions.find((item) => item.id === values[5]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = values[0] as string;
      row.ended_at = (values[1] as Date | null) ?? row.ended_at;
      row.current_end = (values[2] as Date | null) ?? row.current_end;
      row.cancel_at_cycle_end = values[3] as boolean;
      if (values[4]) row.raw_payload = JSON.parse(values[4] as string);
      row.updated_at = new Date();
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (text.includes('UPDATE "doctor_subscriptions"')) {
      const row = subscriptions.find((item) => item.id === values[12]);
      if (!row) return { rows: [], rowCount: 0 };
      row.razorpay_plan_id = values[0] as string;
      row.razorpay_customer_id = (values[1] as string | null) ?? row.razorpay_customer_id;
      row.status = values[2] as string;
      row.short_url = (values[3] as string | null) ?? row.short_url;
      row.paid_count = values[4] as number;
      row.remaining_count = (values[5] as number | null) ?? null;
      row.current_start = (values[6] as Date | null) ?? null;
      row.current_end = (values[7] as Date | null) ?? null;
      row.charge_at = (values[8] as Date | null) ?? null;
      row.ended_at = (values[9] as Date | null) ?? null;
      if (["cancelled", "completed", "expired"].includes(row.status)) {
        row.cancel_at_cycle_end = false;
      }
      row.notes = JSON.parse(values[10] as string);
      row.raw_payload = JSON.parse(values[11] as string);
      row.updated_at = new Date();
      return { rows: [], rowCount: 1 };
    }

    if (text.includes('INSERT INTO "razorpay_webhook_events"')) {
      const eventId = (values[0] as string | null) ?? null;
      if (eventId !== null && webhookEvents.some((item) => item.event_id === eventId)) {
        return { rows: [], rowCount: 0 };
      }
      const id = nextEventId++;
      webhookEvents.push({ id, event_id: eventId, event_name: values[1] as string });
      return { rows: [{ id }], rowCount: 1 };
    }

    if (text.includes('FROM "payments"') && text.includes('WHERE "razorpay_payment_id" = $1')) {
      const found = payments.find((item) => item.razorpay_payment_id === values[0]);
      return { rows: found ? [{ ...found }] : [] };
    }

    if (text.includes('FROM "payments"') && text.includes('"razorpay_payment_id" IS NULL')) {
      return { rows: [] };
    }

    if (text.includes('SELECT "booking_id"') && text.includes('FROM "payments"')) {
      return { rows: [] };
    }

    if (text.includes('INSERT INTO "payments"')) {
      const row: PaymentRow = {
        id: nextPaymentId++,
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
      };
      payments.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    throw new Error(`Unexpected query: ${text}`);
  };

  return {
    plans,
    doctors,
    subscriptions,
    payments,
    webhookEvents,
    query: handleQuery,
    connect: () =>
      ({
        query: handleQuery,
        release() {},
      }) as unknown as PoolClient,
  };
}

const originalEnv = { ...process.env };

beforeEach(() => {
  Object.assign(prisma.doctor, { findUnique: async () => ({ id: 7 }) });
});

afterEach(() => {
  mock.restoreAll();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe("Doctor subscription plans (699 monthly & 8099 yearly)", () => {
  it("defines INR 699 monthly and INR 8099 yearly plans and resolves env vs auto-created Razorpay plans", async () => {
    assert.equal(DOCTOR_SUBSCRIPTION_PLANS.monthly.amount, 69900);
    assert.equal(DOCTOR_SUBSCRIPTION_PLANS.monthly.amount_inr, 699);
    assert.equal(DOCTOR_SUBSCRIPTION_PLANS.yearly.amount, 809900);
    assert.equal(DOCTOR_SUBSCRIPTION_PLANS.yearly.amount_inr, 8099);

    const db = createSubscriptionTestDb([]);
    mock.method(pool, "query", db.query);

    process.env.RAZORPAY_MONTHLY_PLAN_ID = "plan_env_monthly_699";
    delete process.env.RAZORPAY_YEARLY_PLAN_ID;

    const createCalls: Array<Record<string, unknown>> = [];
    mock.method(razorpayGateway, "getClient", () => ({
      plans: {
        async create(params: Record<string, unknown>) {
          createCalls.push(params);
          return { id: "plan_auto_yearly_8099" };
        },
      },
    }) as unknown as Razorpay);

    const monthlyId = await resolveRazorpayPlanId("monthly");
    assert.equal(monthlyId, "plan_env_monthly_699");
    assert.equal(createCalls.length, 0);

    const yearlyId = await resolveRazorpayPlanId("yearly");
    assert.equal(yearlyId, "plan_auto_yearly_8099");
    assert.equal(createCalls.length, 1);
    assert.equal((createCalls[0]?.item as { amount: number }).amount, 809900);
    assert.equal(createCalls[0]?.period, "yearly");

    // Second call uses persisted DB plan ID without calling Razorpay again.
    const yearlyIdAgain = await resolveRazorpayPlanId("yearly");
    assert.equal(yearlyIdAgain, "plan_auto_yearly_8099");
    assert.equal(createCalls.length, 1);

    const listed = await listSubscriptionPlans();
    assert.equal(listed.length, 2);
    assert.equal(listed[0]?.amount_inr, 699);
    assert.equal(listed[0]?.razorpay_plan_id, "plan_env_monthly_699");
    assert.equal(listed[1]?.amount_inr, 8099);
    assert.equal(listed[1]?.razorpay_plan_id, "plan_auto_yearly_8099");
  });
});

describe("Doctor subscription HTTP endpoints & webhook lifecycle", () => {
  it("supports plans listing, create, verify, webhook activation/charge, and cancellation", async () => {
    process.env.JWT_SECRET = "test-secret-with-at-least-32-characters-1234";
    process.env.RAZORPAY_KEY_ID = "rzp_test_key_id";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_key_secret_12345";
    process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_test_webhook_secret_67890";
    delete process.env.RAZORPAY_MONTHLY_PLAN_ID;
    delete process.env.RAZORPAY_YEARLY_PLAN_ID;

    const doctorToken = createAccessToken(7, "doctor");
    const patientToken = createAccessToken(99, "user");

    const db = createSubscriptionTestDb([
      {
        id: 7,
        name: "Dr. Anita",
        email: "anita@example.com",
        phone_number: "+919876543210",
        subscription_status: "inactive",
        subscription_plan: null,
        subscription_expires_at: null,
      },
    ]);
    mock.method(pool, "query", db.query);
    mock.method(pool, "connect", async () => db.connect());

    let cancelCalls = 0;
    let planSeq = 1;
    let subSeq = 1;
    mock.method(razorpayGateway, "getClient", () => ({
      plans: {
        async create(params: { period: string; item: { amount: number } }) {
          return { id: `plan_${params.period}_${planSeq++}` };
        },
      },
      subscriptions: {
        async create(params: { plan_id: string; total_count: number; notes?: Record<string, string> }) {
          return {
            id: `sub_test_${subSeq++}`,
            plan_id: params.plan_id,
            status: "created",
            short_url: "https://rzp.io/i/sub_test",
            total_count: params.total_count,
            paid_count: 0,
            remaining_count: params.total_count,
            notes: params.notes ?? {},
          };
        },
        async cancel(subscriptionId: string, cancelAtCycleEnd: number) {
          cancelCalls += 1;
          return {
            id: subscriptionId,
            status: cancelAtCycleEnd ? "active" : "cancelled",
            current_end: 1800000000,
            ended_at: cancelAtCycleEnd ? null : 1766050000,
          };
        },
      },
    }) as unknown as Razorpay);

    const testApp = express();
    testApp.use(
      express.json({
        verify: (req, _res, buffer) => {
          (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
        },
      }),
    );
    testApp.use("/dr", drSubscriptionRoutes);
    testApp.use("/webhooks/razorpay", razorpayWebhookRoutes);

    const server = await new Promise<ReturnType<typeof testApp.listen>>((resolve) => {
      const listener = testApp.listen(0, "127.0.0.1", () => resolve(listener));
    });

    try {
      const address = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${address.port}`;

      // 1. Public plans listing
      const plansRes = await fetch(`${baseUrl}/dr/subscription/plans`);
      assert.equal(plansRes.status, 200);
      const plansBody = (await plansRes.json()) as {
        plans: Array<{ code: string; amount: number; amount_inr: number; period: string }>;
      };
      assert.deepEqual(
        plansBody.plans.map((p) => ({ code: p.code, amount: p.amount, amount_inr: p.amount_inr, period: p.period })),
        [
          { code: "monthly", amount: 69900, amount_inr: 699, period: "monthly" },
          { code: "yearly", amount: 809900, amount_inr: 8099, period: "yearly" },
        ],
      );

      // 2. Auth guards
      const unauthRes = await fetch(`${baseUrl}/dr/subscription`, { method: "POST" });
      assert.equal(unauthRes.status, 401);

      const patientRes = await fetch(`${baseUrl}/dr/subscription`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${patientToken}`,
        },
        body: JSON.stringify({ plan: "monthly" }),
      });
      assert.equal(patientRes.status, 403);

      // 3. Invalid plan rejected
      const invalidPlanRes = await fetch(`${baseUrl}/dr/subscription`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ plan: "weekly" }),
      });
      assert.equal(invalidPlanRes.status, 400);

      // 4. Create monthly (699) subscription
      const createRes = await fetch(`${baseUrl}/dr/subscription`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ plan: "monthly" }),
      });
      assert.equal(createRes.status, 201);
      const createJson = (await createRes.json()) as {
        subscription: { razorpay_subscription_id: string; status: string };
        checkout: { key_id: string; subscription_id: string; amount: number; amount_inr: number };
      };
      assert.equal(createJson.checkout.key_id, "rzp_test_key_id");
      assert.equal(createJson.checkout.amount, 69900);
      assert.equal(createJson.checkout.amount_inr, 699);
      const subscriptionId = createJson.checkout.subscription_id;

      // 5. Verify checkout payment signature
      const badVerify = await fetch(`${baseUrl}/dr/subscription/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          razorpay_payment_id: "pay_sub_1",
          razorpay_subscription_id: subscriptionId,
          razorpay_signature: "0".repeat(64),
        }),
      });
      assert.equal(badVerify.status, 400);

      const checkoutSignature = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`pay_sub_1|${subscriptionId}`)
        .digest("hex");
      const goodVerify = await fetch(`${baseUrl}/dr/subscription/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          razorpay_payment_id: "pay_sub_1",
          razorpay_subscription_id: subscriptionId,
          razorpay_signature: checkoutSignature,
        }),
      });
      assert.equal(goodVerify.status, 200);
      assert.equal(db.doctors.get(7)?.subscription_status, "authenticated");
      assert.equal(db.doctors.get(7)?.subscription_plan, "monthly");

      // 6. Block duplicate subscription while active/authenticated
      const duplicateCreate = await fetch(`${baseUrl}/dr/subscription`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ plan: "yearly" }),
      });
      assert.equal(duplicateCreate.status, 409);

      // 7. Webhook subscription.charged activates subscription & logs charge payment
      const chargedRaw = JSON.stringify({
        event: "subscription.charged",
        payload: {
          subscription: {
            entity: {
              id: subscriptionId,
              plan_id: db.plans.get("monthly")?.razorpay_plan_id,
              customer_id: "cust_7",
              status: "active",
              current_start: 1766047000,
              current_end: 1768725400,
              charge_at: 1768725400,
              paid_count: 1,
              remaining_count: 11,
              notes: { doctor_id: "7", plan_code: "monthly" },
            },
          },
          payment: {
            entity: {
              id: "pay_sub_1",
              order_id: "order_sub_1",
              subscription_id: subscriptionId,
              amount: 69900,
              currency: "INR",
              status: "captured",
              method: "upi",
              email: "anita@example.com",
              notes: [],
            },
          },
        },
      });
      const chargedSig = createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(chargedRaw)
        .digest("hex");
      const chargedRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Razorpay-Signature": chargedSig,
          "X-Razorpay-Event-Id": "evt_sub_charged_1",
        },
        body: chargedRaw,
      });
      assert.equal(chargedRes.status, 200);
      const chargedJson = (await chargedRes.json()) as {
        subscription_updated: boolean;
        subscription_status: string;
        doctor_id: number;
      };
      assert.equal(chargedJson.subscription_updated, true);
      assert.equal(chargedJson.subscription_status, "active");
      assert.equal(chargedJson.doctor_id, 7);
      assert.equal(db.doctors.get(7)?.subscription_status, "active");
      assert.equal(db.doctors.get(7)?.subscription_expires_at?.toISOString(), new Date(1768725400 * 1000).toISOString());
      assert.equal(db.payments.length, 1);
      assert.equal(db.payments[0]?.razorpay_subscription_id, subscriptionId);
      assert.equal(db.payments[0]?.doctor_id, 7);
      assert.equal(db.payments[0]?.amount, 69900);

      // 8. Get current subscription summary
      const statusRes = await fetch(`${baseUrl}/dr/subscription`, {
        headers: { Authorization: `Bearer ${doctorToken}` },
      });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        active: boolean;
        subscription_status: string;
        subscription_plan: string;
      };
      assert.equal(statusJson.active, true);
      assert.equal(statusJson.subscription_status, "active");
      assert.equal(statusJson.subscription_plan, "monthly");

      // 9. Cancel subscription at cycle end, then cancel immediately
      const cancelCycleEnd = await fetch(`${baseUrl}/dr/subscription/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ cancel_at_cycle_end: true }),
      });
      assert.equal(cancelCycleEnd.status, 200);
      const cancelCycleJson = (await cancelCycleEnd.json()) as {
        cancel_at_cycle_end: boolean;
        subscription: { status: string; cancel_at_cycle_end: boolean };
      };
      assert.equal(cancelCycleJson.cancel_at_cycle_end, true);
      assert.equal(cancelCycleJson.subscription.status, "active");

      const cancelNow = await fetch(`${baseUrl}/dr/subscription/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ cancel_at_cycle_end: false }),
      });
      assert.equal(cancelNow.status, 200);
      assert.equal(cancelCalls, 2);
      assert.equal(db.doctors.get(7)?.subscription_status, "cancelled");

      // 10. Can now subscribe to yearly (8099) plan after cancellation
      const yearlyRes = await fetch(`${baseUrl}/dr/subscription`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ plan: "yearly" }),
      });
      assert.equal(yearlyRes.status, 201);
      const yearlyJson = (await yearlyRes.json()) as {
        checkout: { amount: number; amount_inr: number; plan_code: string };
      };
      assert.equal(yearlyJson.checkout.plan_code, "yearly");
      assert.equal(yearlyJson.checkout.amount, 809900);
      assert.equal(yearlyJson.checkout.amount_inr, 8099);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("prevents stale subscription webhooks or older cancelled subscriptions from downgrading newer active state", async () => {
    const db = createSubscriptionTestDb([
      {
        id: 10,
        name: "Dr. Raj",
        email: "raj@example.com",
        phone_number: "+919876500001",
        subscription_status: "inactive",
        subscription_plan: null,
        subscription_expires_at: null,
      },
    ]);
    mock.method(pool, "connect", async () => db.connect());

    await processRazorpayWebhook(
      {
        event: "subscription.charged",
        payload: {
          subscription: {
            entity: {
              id: "sub_old",
              plan_id: "plan_monthly",
              status: "active",
              paid_count: 1,
              current_end: 1770000000,
              notes: { doctor_id: "10", plan_code: "monthly" },
            },
          },
        },
      },
      "evt_sub_old_1",
    );

    // Delayed authenticated event must not downgrade active subscription.
    await processRazorpayWebhook(
      {
        event: "subscription.authenticated",
        payload: {
          subscription: {
            entity: {
              id: "sub_old",
              plan_id: "plan_monthly",
              status: "authenticated",
              paid_count: 0,
              notes: { doctor_id: "10", plan_code: "monthly" },
            },
          },
        },
      },
      "evt_sub_old_stale_auth",
    );
    assert.equal(db.subscriptions[0]?.status, "active");
    assert.equal(db.subscriptions[0]?.paid_count, 1);

    // Activate newer yearly subscription, then cancel old one -> Doctor stays active on yearly.
    await processRazorpayWebhook(
      {
        event: "subscription.activated",
        payload: {
          subscription: {
            entity: {
              id: "sub_new_yearly",
              plan_id: "plan_yearly",
              status: "active",
              paid_count: 1,
              current_end: 1800000000,
              notes: { doctor_id: "10", plan_code: "yearly" },
            },
          },
        },
      },
      "evt_sub_new_1",
    );

    await processRazorpayWebhook(
      {
        event: "subscription.cancelled",
        payload: {
          subscription: {
            entity: {
              id: "sub_old",
              plan_id: "plan_monthly",
              status: "cancelled",
              ended_at: 1766050000,
              notes: { doctor_id: "10", plan_code: "monthly" },
            },
          },
        },
      },
      "evt_sub_old_cancel",
    );

    assert.equal(db.doctors.get(10)?.subscription_status, "active");
    assert.equal(db.doctors.get(10)?.subscription_plan, "yearly");
  });
});
