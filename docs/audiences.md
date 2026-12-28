# Audiences, contacts, and unsubscribe links

PaperBoy stores organization-owned audiences without an application-level audience or contact-count cap. A contact has a normalized email address, an optional name, and an `unsubscribed_at` instant. Owners and admins manage the records; current members can read them. Tenant context comes only from the signed-in session or bearer key.

PaperBoy supports permission-based lists. The console and documentation do not offer list purchasing, enrichment, scraping, or a contact marketplace. Operators are responsible for importing recipients who gave the sender permission.

## REST and CSV

- `GET` and `POST /api/v1/audiences`
- `GET`, `PATCH`, and `DELETE /api/v1/audiences/:audienceId`
- `GET` and `POST /api/v1/audiences/:audienceId/contacts`
- `GET`, `PATCH`, and `DELETE /api/v1/audiences/:audienceId/contacts/:contactId`
- `POST /api/v1/audiences/:audienceId/contacts/import` with `Content-Type: text/csv`

Cross-organization IDs remain hidden as 404. Audience names are case-insensitively unique per organization. Contact addresses are unique inside an audience. Deleting an audience cascades to its contacts and requires explicit console/MCP confirmation. Console bulk deletion can remove every unsubscribed contact from one audience while retaining organization suppression records, so addresses that used an unsubscribe link remain opted out. A contact that an app or a member marked as unsubscribed is remembered only by that mark, which goes with it: importing the address again makes it active.

The signed-in console at `/app/audiences` searches both lists. `audienceQuery` filters the audience picker by name; `contactQuery` filters the selected audience's contacts by email or name. Both are case-insensitive substring matches evaluated by tenant-scoped D1 queries, not in the browser, and `%`, `_`, and `\` match literally. Contacts are shown 100 to a page (`contactPage`), and saving or removing one keeps the search and page. A contact search never rescopes the unsubscribed count beside it, which continues to describe the whole audience. Because that bulk deletion always removes every unsubscribed contact in the audience rather than only the rows on screen, it is refused while a contact search is active: the console disables the control, and the server action independently rejects any submission carrying an active search term, redirecting back with an error and the search intact. Clear the search to delete. Selecting an audience keeps it selected even when a picker search excludes it. Search is console-only; the REST list of audiences takes no query parameter, and that of contacts only `limit` (up to 500) and `after`.

CSV must be valid UTF-8 and at most 1 MiB per import. The file has an `email` column and optionally a `name` column, in either order. Semicolons or tabs may separate them instead of commas, if the first row does the same. Blank rows and unnamed blank columns are ignored. Repeated imports can grow an audience without a PaperBoy contact-count cap.

```csv
email,name
ada@example.net,Ada Lovelace
grace@example.net,Grace Hopper
```

Quoted fields, commas inside quoted names, CRLF, LF, and a UTF-8 BOM are accepted. Unsupported columns, malformed quoting, invalid addresses, or overlong names reject the whole file before mutation. Duplicate rows use the last normalized occurrence. Existing names update only when changed, and a file without a `name` column, or a row that ends before it, leaves them as they are; a blank name clears one; replaying identical CSV is idempotent and reports unchanged rows. Import cannot clear `unsubscribed_at`.

## Broadcast snapshots

Broadcast creation accepts `audience_id`, not caller-supplied recipient records. PaperBoy checks that the audience belongs to the API key's organization, snapshots only contacts whose `unsubscribed_at` is null, whose address is not unsubscribed on an [organization-level contact](segments.md), and whose address is not on the organization suppression list, and preserves contact IDs privately on the snapshot. A missing, empty, or cross-tenant audience fails before any message is queued. Importing a contact that already has an `unsubscribed` suppression stores `unsubscribed_at` so the console matches the send gate.

Somebody who joins the audience after a broadcast was planned does not get it, and somebody removed from the audience, rather than opted out, still does. The console's **Broadcasts** page says so under each planned broadcast, with a button to use the audience as it is now. Over the API, send `PATCH /api/v1/broadcasts/:broadcastId` with the same `audience_id`. Deleting an audience does not cancel what was planned for it either, and the page says that too.

Each recipient receives these template variables:

- `name` and `email`
- `contact.name` and `contact.email`
- `unsubscribe_url`

A broadcast knows nothing else about a recipient. One whose template requires another variable is refused, as it would fail for everybody. A variable that the template does not require is left blank, and the console refuses those too. The test email of a scheduled broadcast has the same blanks as the real one.

If an available HTML or text body does not reference `unsubscribe_url`, PaperBoy appends a simple footer. The rendered link is stored in the same provider-neutral semantic message as the rest of the body. Suppressions and both contact flags are checked again immediately before each queue insertion, so someone who opts out after a broadcast is scheduled is recorded as `suppressed` instead of mailed. The same is checked once more when each email is handed to the provider.

## Signed unsubscribe flow

Set a stable externally reachable `PAPERBOY_PUBLIC_URL` and a dedicated Base64-encoded 32-byte `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY` in every web and MCP process that can create broadcasts. Do not reuse the Better Auth, DKIM, webhook, API, SMTP, or Cloudflare secret.

Tokens hold the organization, the contact, and the mailed address, encrypted with AES-256-GCM under a key derived from the signing key, so the address does not appear in the link. They intentionally have no expiry, and they keep working after the contact, its audience, or the broadcast is deleted, so recipients can opt out from old email. If the contact has a different address by then, both addresses are opted out. Links in mail sent by earlier versions name only the contact and work while it exists. Replacing the signing key breaks every link already sent, unless you [keep the old key next to it](secrets.md#keys-for-links-in-sent-mail).

Opening `/unsubscribe?token=...` verifies enough to show a confirmation page but performs no mutation. This prevents link scanners from silently opting recipients out. Confirmation verifies the token again, sets `unsubscribed_at` for the same address across all audiences in that organization, and upserts an organization-wide `unsubscribed` suppression in one atomic D1 batch. Replays are safe. A modified token does not touch the database.

Every broadcast message also carries `List-Unsubscribe` and `List-Unsubscribe-Post` headers (RFC 8058), which Gmail, Yahoo, and Outlook require from bulk senders. The mailbox provider's unsubscribe button posts `List-Unsubscribe=One-Click` to `/unsubscribe/one-click?token=...`, which opts the recipient out without a confirmation page. A `GET` of the same link only redirects to that page. A failed save answers 503 so the provider retries. The headers need an HTTPS `PAPERBOY_PUBLIC_URL`, and self-hosted DKIM signs both.

The suppression gate stops future transactional, batch, broadcast, REST, MCP, SMTP, and Cloudflare-bound queue insertion. A stronger permanent-bounce or complaint reason is not downgraded by unsubscribe.

## MCP and timezones

The first-class MCP tools are:

- `paperboy_list_audiences`, `paperboy_get_audience`, `paperboy_create_audience`, `paperboy_update_audience`, `paperboy_delete_audience`
- `paperboy_list_contacts`, `paperboy_get_contact`, `paperboy_create_contact`, `paperboy_update_contact`, `paperboy_delete_contact`, `paperboy_import_contacts`
- `paperboy_delete_unsubscribed_contacts` removes all unsubscribed contacts from one audience after `confirm: true`; organization suppressions remain

No tool accepts an organization ID. Reads require current membership; mutations re-check that the API key creator is an owner or admin. Destructive tools require `confirm: true`. The authenticated `paperboy://docs/audiences` resource carries this operating contract.

D1 stores every instant as UTC epoch milliseconds. REST and MCP return RFC 3339 UTC and MCP identifies `protocolTimeZone: UTC`. The console formats contact, audience, and unsubscribe instants in the signed-in user's timezone. Unauthenticated confirmation copy does not invent another local timezone.

## Cloudflare Email Service

Unsubscribe generation happens before provider selection. SMTP and Cloudflare Email Sending receive the same rendered HTML/text and signed PaperBoy URL. The Cloudflare structured payload remains unsigned and omits PaperBoy-owned Date or DKIM headers; Cloudflare applies its own DKIM/ARC policy after submission.

Cloudflare separately owns its `cf-bounce` return path, bounce analytics, and provider suppression pipeline. PaperBoy never replaces, deletes, or bypasses those controls. PaperBoy's contact and suppression state complements Cloudflare by blocking locally before a provider request.
