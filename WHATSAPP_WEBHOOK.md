# WhatsApp Cloud API Webhook

1. Set `WHATSAPP_VERIFY_TOKEN` to a private, arbitrary token and `WHATSAPP_APP_SECRET` to the App Secret from your Meta app. For sending messages, also set `WHATSAPP_TOKEN` to a WhatsApp Cloud API access token, `PHONE_NUMBER_ID` to the sending phone number ID, and `API_KEY` to a private key for the test endpoint. `WHATSAPP_API_VERSION` is optional and defaults to `v25.0`.
2. Make the backend publicly reachable over HTTPS.
3. In the Meta app dashboard, open WhatsApp > Configuration and set the callback URL to `https://<your-domain>/webhooks/whatsapp` and the verify token to the exact `WHATSAPP_VERIFY_TOKEN` value.
4. Subscribe the webhook to the `messages` field.

The GET endpoint completes Meta's verification challenge. The POST webhook validates `X-Hub-Signature-256` using the Meta App Secret, acknowledges valid events with HTTP 200, logs delivery statuses, and echoes incoming text messages.

To send a test message from your server, call `POST /send` with the `x-api-key` header:

```json
{
	"to": "15551234567",
	"text": "Hello from my server"
}
```

Alternatively, send a template by passing its name instead of `text`:

```json
{
	"to": "15551234567",
	"template": "hello_world"
}
```