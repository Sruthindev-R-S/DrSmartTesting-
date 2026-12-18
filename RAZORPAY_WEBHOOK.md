# Razorpay Webhook API

## Configuration
1. Set `RAZORPAY_WEBHOOK_SECRET` in `.env` to the Webhook Secret configured in your Razorpay Dashboard.
2. Expose your backend over HTTPS and set the Razorpay webhook URL to:
   `https://<your-domain>/webhooks/razorpay`
3. Apply the Prisma migration `20261218140000_add_razorpay_webhook_payments` (`npx prisma migrate deploy`) to create `payments`, `razorpay_webhook_events`, and add payment columns on `bookings`.

## Endpoint

`POST /webhooks/razorpay`

### Headers
- `X-Razorpay-Signature` (required): HMAC-SHA256 hex digest of the raw JSON request body signed with `RAZORPAY_WEBHOOK_SECRET`.
- `X-Razorpay-Event-Id` (optional): Razorpay event ID used to deduplicate webhook retries in `razorpay_webhook_events`.

### Supported Events
- `payment.authorized` -> records payment (`authorized`), updates matched booking `payment_status` to `authorized`.
- `payment.captured`, `order.paid`, `payment_link.paid` -> records payment (`captured`), marks matched booking `payment_status = "paid"` and `status = true`.
- `payment.failed` -> records failure metadata (`failed`), updates matched booking `payment_status` to `failed` (without downgrading an already paid booking).
- `payment_link.partially_paid`, `payment_link.expired`, `payment_link.cancelled` -> records payment link state and updates matched booking if not yet paid.
- `refund.created`, `refund.processed`, `refund.failed` -> updates `amount_refunded` and payment/booking status (`partially_refunded`, or `refunded` + `status = false` on full refund).
- `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`, `subscription.paused`, `subscription.resumed` -> updates `doctor_subscriptions`, syncs `Doctor.subscription_status` / `subscription_plan` / `subscription_expires_at`, and records subscription charges in `payments`.
- Any other valid signed Razorpay event is stored in `razorpay_webhook_events` and acknowledged with `200 OK` (`status: "ignored"`).

### Booking Matching Precedence
1. Existing payment linked by `razorpay_payment_id` or `razorpay_order_id`
2. `bookings.razorpay_order_id` matching the payload's `order_id`
3. `notes.booking_id` / `notes.bookingId`, `payment_link.reference_id` (e.g. `42` or `booking_42`), or `order.receipt` (`booking_42`)

### Response Codes
- `200 OK`: Verified and processed (`status: "processed" | "duplicate" | "ignored"`).
- `400 Bad Request`: Malformed JSON or missing `event` / `payload` object.
- `401 Unauthorized`: Missing or invalid `X-Razorpay-Signature` / raw body.
- `503 Service Unavailable`: `RAZORPAY_WEBHOOK_SECRET` is not configured.
- `500 Internal Server Error`: Transient database or processing error (triggers Razorpay retry).
