# WhatsApp Cloud API Webhook

1. Set `WHATSAPP_VERIFY_TOKEN` to a private, arbitrary token and `WHATSAPP_APP_SECRET` to the App Secret from your Meta app. Add both to the deployment environment and restart the service.
2. Make the backend publicly reachable over HTTPS.
3. In the Meta app dashboard, open WhatsApp > Configuration and set the callback URL to `https://<your-domain>/webhooks/whatsapp` and the verify token to the exact `WHATSAPP_VERIFY_TOKEN` value.
4. Subscribe the webhook to the `messages` field.

The GET endpoint completes Meta's verification challenge. The POST endpoint validates `X-Hub-Signature-256` using the Meta App Secret and acknowledges valid WhatsApp Business Account events with HTTP 200. Events are not currently stored or processed further.