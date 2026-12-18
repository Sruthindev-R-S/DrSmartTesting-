# Doctor Subscription API

## Plans
- `monthly`: **INR 699 / month** (`69900` paise, `period: "monthly"`, `interval: 1`)
- `yearly`: **INR 8099 / year** (`809900` paise, `period: "yearly"`, `interval: 1`)

## Configuration
Set in `.env`:
- `RAZORPAY_KEY_ID` & `RAZORPAY_KEY_SECRET` (required for creating/verifying/cancelling subscriptions and auto-creating plans)
- `RAZORPAY_WEBHOOK_SECRET` (for `POST /webhooks/razorpay` subscription webhook events)
- `RAZORPAY_MONTHLY_PLAN_ID` & `RAZORPAY_YEARLY_PLAN_ID` (optional; if omitted, the backend auto-creates them once via Razorpay Plans API and saves them in `subscription_plans`)

Apply database migrations:
```bash
npx prisma migrate deploy
```

## Endpoints

### 1. List Plans
`GET /dr/subscription/plans`

Returns the active `monthly` (INR 699) and `yearly` (INR 8099) plans.

### 2. Sync Plans to Razorpay (Doctor Auth)
`POST /dr/subscription/plans/sync`
Header: `Authorization: Bearer <doctorAccessToken>`

Resolves or auto-creates Razorpay plans for both `monthly` (699) and `yearly` (8099) and saves their `razorpay_plan_id`.

### 3. Get Current Doctor Subscription (Doctor Auth)
`GET /dr/subscription`
Header: `Authorization: Bearer <doctorAccessToken>`

Returns `{ subscription_status, subscription_plan, subscription_expires_at, active, current_subscription, subscriptions }`.

### 4. Create Subscription Checkout (Doctor Auth)
`POST /dr/subscription`
Header: `Authorization: Bearer <doctorAccessToken>`

```json
{
  "plan": "monthly"
}
```
(`"monthly"` or `"yearly"`, optional `total_count` 1-120, optional `customer_notify` boolean)

Returns `201 Created` with `subscription` and `checkout` (`key_id`, `subscription_id`, `short_url`, `amount`, `amount_inr`, `currency`). Rejects with `409 Conflict` if the doctor already has an active or pending subscription.

### 5. Verify Subscription Checkout Signature (Doctor Auth)
`POST /dr/subscription/verify`
Header: `Authorization: Bearer <doctorAccessToken>`

```json
{
  "razorpay_payment_id": "pay_...",
  "razorpay_subscription_id": "sub_...",
  "razorpay_signature": "..."
}
```

### 6. Cancel Subscription (Doctor Auth)
`POST /dr/subscription/cancel`
Header: `Authorization: Bearer <doctorAccessToken>`

```json
{
  "cancel_at_cycle_end": true
}
```
(`cancel_at_cycle_end` defaults to `true`; pass `false` to cancel immediately.)
