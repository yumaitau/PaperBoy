# Suppression list

PaperBoy keeps one suppression list per organization. Reasons are `manual`, `unsubscribed`, `bounced`, and `complained`. The same table is checked by single sends, idempotent replays, batches, broadcasts, HTTP, and MCP before a queue row is inserted, and once more when the email is handed over, since it may have waited for its schedule or a provider limit. One stopped then is `failed` with the code `recipient_suppressed`. The gate is provider-neutral, so a suppressed address never reaches SMTP, Cloudflare Email Sending, or Amazon SES.

Owners and admins can create, update, delete, and import suppressions. Current organization members can read them. Tenant context always comes from the signed-in session or bearer key; callers never supply an organization ID.

## REST API

- `GET /api/v1/suppressions?query=example.net&reason=bounced&limit=100`, up to 500 at a time. Pass the last ID you received as `after` for the next page
- `POST /api/v1/suppressions` with `{"email":"reader@example.net","reason":"manual"}`
- `GET /api/v1/suppressions/:suppressionId`
- `PATCH /api/v1/suppressions/:suppressionId` with `email`, `reason`, or both
- `DELETE /api/v1/suppressions/:suppressionId`
- `POST /api/v1/suppressions/import` with a `Content-Type: text/csv` body

Cross-organization IDs remain hidden as 404. Duplicate addresses return 409. Removing an entry allows future PaperBoy sends, so the console and `paperboy_delete_suppression` require explicit confirmation.

Somebody who opted out is marked unsubscribed in your audiences too, and that stays: broadcasts go on leaving them out. If they ask to come back, remove the entry, then choose **Subscribe again** next to them under **Lists**, or send `PATCH /api/v1/contacts/:email` with `{"unsubscribed":false}`.

## CSV import

CSV must be UTF-8, no larger than 1 MiB, and contain at most 5,000 non-empty data rows. The columns are `email` and, if you like, `reason`, separated by commas, or by semicolons or tabs if the first row uses those. Omitted reasons default to `manual`.

```csv
email,reason
former-reader@example.net,manual
opted-out@example.net,unsubscribed
hard-bounce@example.net,bounced
complaint@example.net,complained
```

Quoted RFC-style fields, CRLF, LF, and a UTF-8 BOM are accepted. Unsupported columns, malformed quoting, invalid addresses, and unknown reasons reject the whole import before mutation. Duplicate CSV rows and existing records preserve the strongest reason: `complained`, then `bounced`, then `unsubscribed`, then `manual`. Replaying the same import is safe and reports unchanged rows. An address on an international domain, such as `info@müller.de`, is kept and shown as `info@xn--mller-kva.de`, which is where mail for it goes; search finds it either way. An `unsubscribed` row also sets `unsubscribed_at` on matching organization contacts. Broadcast snapshots skip every suppressed address, including bounced and complained entries.

If you previously sent with Resend, export unsubscribed contacts plus the Resend suppression list and import them here. Map Resend `bounce` to `bounced`, `complaint` to `complained`, and globally unsubscribed contacts to `unsubscribed`. Future sends, including remaining broadcast recipients, check this table before a queue row is inserted.

## MCP and timezones

The first-class MCP surface provides `paperboy_list_suppressions`, `paperboy_get_suppression`, `paperboy_create_suppression`, `paperboy_update_suppression`, `paperboy_delete_suppression`, and `paperboy_import_suppressions`. All use the organization bound to the authenticated API key and share the REST/console service layer.

Stored instants and REST/MCP timestamps are RFC 3339 UTC. The console formats them in the signed-in user's timezone.

## Cloudflare Email Service

PaperBoy suppressions run before provider selection, so they protect Cloudflare SMTP and future Cloudflare REST/Workers adapters without changing the provider-neutral queue. Cloudflare also maintains its own `cf-bounce` return path and provider suppression pipeline. These controls complement each other: deleting a PaperBoy entry does not delete or bypass a Cloudflare provider suppression, and PaperBoy does not replace Cloudflare bounce analytics.

## Amazon SES

Signed SNS or authenticated EventBridge feedback passes through the same tenant service. A permanent SES bounce adds `bounced`; a complaint adds `complained`; transient bounces and delivery delays do not suppress. The event must name a message of the organization, by the tag PaperBoy gives each one or by its SES message ID, and the recipient must be one of its recipients. SES may also enforce its independent account-level suppression list, so deleting a PaperBoy record does not guarantee SES will accept a later recipient.
