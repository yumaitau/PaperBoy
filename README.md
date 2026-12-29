# PaperBoy

Self-hosted transactional email. A cheaper Resend you run on your own box.

![PaperBoy banner](docs/banner.jpg)

## Product tour

PaperBoy uses a postal-stationery interface across the whole console, from live
delivery reporting to provider operations. The people, mail, and credentials
shown are made up: `scripts/capture-screenshots.mjs` takes these pictures from a
local build.

<p align="center">
  <img src="docs/screenshots/overview-desktop.png" alt="PaperBoy overview with delivery metrics, an activity chart, and recent email" width="100%">
</p>

| Compose and delivery | Templates and audiences |
| --- | --- |
| <img src="docs/screenshots/send-email-desktop.png" alt="PaperBoy test email composer" width="100%"> | <img src="docs/screenshots/templates-desktop.png" alt="PaperBoy email template editor" width="100%"> |
| <img src="docs/screenshots/delivery-desktop.png" alt="PaperBoy delivery log" width="100%"> | <img src="docs/screenshots/audiences-desktop.png" alt="PaperBoy audience and contact management" width="100%"> |

| Audience hygiene | Scheduled broadcasts |
| --- | --- |
| <img src="docs/screenshots/audience-unsubscribe-cleanup-desktop.png" alt="PaperBoy bulk cleanup control for unsubscribed audience contacts while retaining organization suppressions" width="100%"> | <img src="docs/screenshots/broadcasts-desktop.png" alt="PaperBoy immediate and scheduled broadcast console with HTML preview controls" width="100%"> |

| Frozen broadcast preview | Suppression operations |
| --- | --- |
| <img src="docs/screenshots/broadcast-preview-desktop.png" alt="PaperBoy scheduled broadcast workspace with its envelope, HTML source, and preview" width="100%"> | <img src="docs/screenshots/suppressions-desktop.png" alt="PaperBoy suppression list creation, CSV import, search, and reason filtering" width="100%"> |

| API access | Provider operations |
| --- | --- |
| <img src="docs/screenshots/api-keys-desktop.png" alt="PaperBoy API key management with masked credentials, expiry, and an audit log" width="100%"> | <img src="docs/screenshots/organization-desktop.png" alt="PaperBoy organization, send-rate limit, and outbound-provider operations" width="100%"> |

<p align="center">
  <img src="docs/screenshots/settings-desktop.png" alt="PaperBoy timezone and account security settings" width="100%">
</p>

| Mobile overview | Mobile navigation |
| --- | --- |
| <img src="docs/screenshots/overview-mobile.png" alt="PaperBoy mobile dashboard overview" width="390"> | <img src="docs/screenshots/navigation-mobile.png" alt="PaperBoy mobile postal navigation drawer" width="390"> |

## Stack (locked)

- Next.js 16.4 App Router
- Instant navigation (no full reloads on dashboard routes)
- Drizzle ORM + Cloudflare D1 (SQLite)
- Bun 1.4 runtime, package manager, and test runner
- Cloudflare Workers (via vinext), Queues + per-minute Cron for jobs, R2 for attachments, Email Sending/Routing for mail
- Better Auth
- First-class MCP server over the same domain services as HTTP and the console
- CI on GitHub's native Linux ARM64 runner with a Mailpit service container, the fixed `Australia/Sydney` application timezone, and read-only repository permissions. Fork pull requests are skipped; same-repository pull requests and `main` pushes run the full gate, and the gate ends by building the Worker bundle.

## Deployment

PaperBoy runs on Cloudflare Workers and deploys with the `cf` CLI from `cloudflare.config.ts`. Where it runs is yours to set and never committed: put these in the environment, or in `.env.deploy`, which Git ignores.

```sh
PAPERBOY_PRODUCTION_URL=https://paperboy.example.com
PAPERBOY_PRODUCTION_D1_ID=<database id>
PAPERBOY_PRODUCTION_SENDER_DOMAINS=mail.example.com   # onboarded in Cloudflare Email Sending, comma-separated
```

### First installation

1. Create the database, the bucket for attachments, and the two queues. Their names are fixed. Fill in the settings above only after the first command has printed the database ID: with some of them missing, `cf` stops here.

   ```sh
   cf d1 create --name paperboy
   cf r2 buckets create --name paperboy-attachments
   cf queues create --queue-name paperboy-jobs
   cf queues create --queue-name paperboy-jobs-dlq
   cf d1 migrations apply <database id> --dir migrations
   ```

2. Write the six secrets to a file that Git ignores, such as `.env.secrets`, each with a value of its own from `openssl rand -base64 32`: `BETTER_AUTH_SECRET`, `PAPERBOY_DKIM_ENCRYPTION_KEY`, `PAPERBOY_WEBHOOK_ENCRYPTION_KEY`, `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY`, `PAPERBOY_OPEN_TRACKING_SIGNING_KEY`, and `PAPERBOY_SHARE_SIGNING_KEY`. Keep them in a password manager, as Cloudflare never shows them again.
3. Set `PAPERBOY_PRODUCTION_SIGNUP=first`, then build and deploy as below, adding `--secrets-file .env.secrets` this once. Delete the file afterwards.
4. Open `/sign-up` straight away and create your account. Nobody else can sign up after that: invite them under **Organization**. If it is closed already, somebody was quicker, or your own attempt failed halfway: delete the database and begin again.
5. Once you are in, set `PAPERBOY_PRODUCTION_SIGNUP=false`, build, and deploy again. Sign-up is closed as it is, but a database that you empty or restore to before your account would open it again to whoever comes first.

Without that setting sign-up is closed, also to you. `true` opens it to everybody, and [everybody with an account may send as your domains](docs/outbound-providers.md#who-may-use-the-operators-credentials).

### Settings and builds

Set `PAPERBOY_PRODUCTION_PLACEMENT` to the cloud region nearest your D1 database, such as `aws:ap-southeast-2` for one in Sydney, if apps far from it send through PaperBoy. Requests then cross the ocean once instead of once for every query. Unset, Cloudflare decides by itself, for which it needs a fair amount of traffic. `cf d1 query <database id> --sql "select 1"` shows where the database is, as `served_by_colo`.

`PAPERBOY_PREVIEW_URL`, `PAPERBOY_PREVIEW_D1_ID`, and `PAPERBOY_PREVIEW_SENDER_DOMAINS` do the same for a separate `paperboy-preview` Worker. The settings are fixed at build time:

```sh
bun run build:vinext && cf deploy --prebuilt                                # production
bun run build:vinext --mode preview && cf deploy --prebuilt --mode preview  # preview
```

A build without them is for testing only. Secrets (`BETTER_AUTH_SECRET`, `PAPERBOY_*_KEY`) are Worker secrets: keep a copy, and read [how to change them](docs/secrets.md) before you do. See [upgrading](docs/upgrading.md), [moving from AWS](docs/cloudflare-cutover.md), and the [D1 port guide](docs/d1-port-guide.md). Local MCP clients can use `bun run mcp:stdio`. Each signed-in user can choose their IANA timezone in Settings; stored instants and public protocol timestamps remain UTC.

## Security

PaperBoy's repository-scoped [threat model](docs/threat-model.md) covers Better Auth sessions, authenticator MFA, passkeys, REST and first-class MCP authentication, tenant boundaries, UTC/IANA timezone handling, DKIM and webhook key storage, self-hosted SMTP, Cloudflare Email Service, attachments, and GitHub-hosted ARM64 CI. Its limits are explicit: a leaked bearer key remains usable until revoked, an incorrectly configured MTA can become an open relay, and provider acceptance is not proof of final delivery.

There is no password reset by email: [how to let somebody back in](docs/locked-out.md) needs access to the database. Password sign-in supports TOTP MFA, single-use recovery codes, 30-day trusted devices, and a 15-minute account lock after five failed second-factor attempts. Passkeys are a phishing-resistant passwordless sign-in option and can be enrolled, named, listed, and deleted in Settings. Before enrolling passkeys in production, set `BETTER_AUTH_URL` and `PAPERBOY_PASSKEY_ORIGIN` to the exact external HTTPS origin and set `PAPERBOY_PASSKEY_RP_ID` to that host or a valid parent domain. A passkey sign-in is a standalone passwordless factor; it is not followed by the TOTP challenge used for password sign-in.

Run `bun run security:secrets` before pushing. CI scans full Git history with pinned, checksum-verified Gitleaks default rules plus explicit AWS-key, PaperBoy API-key, webhook-secret, service-key, SMTP-credential, and Cloudflare Email token patterns. Scanning runs locally; the repository is not uploaded to a security SaaS. A clean scan cannot find every runtime or novel secret, so rotate any exposed credential before cleaning source history.

## Theme

Paper watermark (newsprint, cream stock). Light blue accent `#7EB8DA`. Ink `#1A1A1A`. No neon, no dark SaaS chrome.

## Database

PaperBoy uses Cloudflare D1 through Drizzle ORM (`sqlite-core`). Migrations live in `migrations/`; apply them with:

```sh
cf d1 migrations apply --dir migrations <database-id>
bun src/migrate.ts --local .data/paperboy.sqlite   # local SQLite for development
```

Generate a migration after changing `src/db/schema.ts` with `bun run db:generate`. D1 has no interactive transactions, so multi-statement writes use `db.batch([...])` with guarded writes (see the port guide). A D1 database holds at most 10 GB and refuses every write once it is full. Nearly all of that is email bodies: a receipt with 15 KB of HTML takes about 18 KB, so 10 GB holds about 570,000 of them, but only about 165,000 newsletters of 60 KB. Set `PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS` to have the per-minute cron remove the bodies of emails that were sent or cancelled longer ago than that. One that was scheduled far ahead, or sent again much later, can keep its body for up to a week more. Their recipients, subject, status, events, and attachments stay, as do the bodies of failed emails, which can still be sent again. What is left of an email with three events is about 1.3 KB, and another 2.1 KB of webhook records for each endpoint; `PAPERBOY_WEBHOOK_LOG_RETENTION_DAYS` deletes the records of webhook events that were accepted, or failed for good, longer ago than that. Unset, everything is kept. From 80% full, the console's Emails page and the Worker's logs say so.

To go back to an earlier moment after a mistake, follow [restoring the database](docs/restoring.md). A restore by itself sends old mail again and forgets opt-outs.

Tests run against `src/db/local.ts`, a bun:sqlite stand-in that enforces D1's limits.

All stored instants and public protocol timestamps are UTC. PaperBoy persists each user's IANA timezone and uses it for every user-facing calendar, console, log, and scheduling surface. New accounts default to `Australia/Sydney` until they choose another zone in Settings.

## API keys

Bearer keys start with `pb_live_` or `pb_test_`. The console mints live keys; a test key can only be created by another test key. A key contains a public identifier and a 256-bit secret; the database stores the identifier and SHA-256 hash, never the raw key. The raw value is shown once. Revocation is enforced by the shared HTTP/MCP authentication boundary on the next request. A key can carry an expiry set at creation (`expires_at` over REST, `expiresAt` over MCP, or the console's Expires menu); keys never expire by default, and an expiry cannot be extended afterwards. A key that creates others cannot give them permissions it lacks or a later expiry than its own.

A key acts for the member who created it. Every REST and MCP operation, including sends, re-checks that member's current role, and removing a member revokes their keys and withdraws the invitations they sent that are still open. A broadcast that a revoked key or a former member had planned is held; an owner or admin can take it over on the console's **Broadcasts** page, and it then goes out under their account to everybody who has not had it. Owners change the role of anybody else under **Organization**, and every other member can leave there. An owner can do neither to themselves, so that an organization always has one; to hand it over, make somebody else an owner, who can then change your role. Whoever gets a role that cannot invite has their open invitations withdrawn. A key that manages keys can only create or rescope keys in its own environment and within its own scopes; omitted scopes inherit the calling key's scopes. Editing another member's key requires at least their role. Deletions use dedicated `*.delete` permissions (owners and admins); the agency role can manage but not delete. A revoked key can be permanently deleted from the console once no scheduled, running or paused broadcast was sent with it. Key creation, updates, revocation and deletion are recorded in an audit log shown on the API keys page.

Organization invitations are bound to the emailed link. With public sign-up disabled, an account can only be created from a valid invitation link, and accepting from that link verifies the address. Accepting from inside the console requires an already-verified email. An invitation works for 30 days; inviting the same address again sends a new link and starts them afresh. Owners and admins can withdraw a pending invitation from the Organisation page, which stops its link working.

## Organization rate limits

Every accepted message consumes one D1 rate-limit slot shared by all keys in its organization and environment. Defaults are `PAPERBOY_LIVE_RATE_LIMIT_PER_MINUTE=60` and the higher `PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE=600`. Both must be whole numbers from 1 to 1,000,000 and the effective test cap must remain higher than live. Owners and admins can set or clear per-organization overrides in the Organization console, through `GET`/`PATCH /api/v1/rate-limits`, or with the first-class `paperboy_get_rate_limits` and `paperboy_update_rate_limits` MCP tools; members can read them.

Windows are fixed UTC minutes. The counter update and queue insert share one database transaction, so parallel web/MCP processes cannot exceed the cap. Validation failures, suppressed recipients, rolled-back attachment writes, and idempotent replays consume no slot. A rejected single send returns HTTP 429, `Retry-After`, and a `rate_limit_exceeded` body containing the environment, effective limit, and matching retry delay. Mixed batches preserve accepted neighbors with 207 and retry metadata; an entirely capped batch returns 429. A broadcast that reaches the cap waits with its remaining recipients pending and carries on by itself when the window resets.

The gate runs before provider queue insertion. Self-hosted SMTP and Cloudflare Email Sending therefore receive identical behavior, without a provider-specific counter. See the [rate-limit API, MCP, concurrency, timezone, and Cloudflare guide](docs/rate-limits.md).

## Open tracking

Open tracking is a persisted organization setting and is off by default. Current members can read it; owners and admins can change it in the Organization console, through `GET`/`PATCH /api/v1/open-tracking`, or with the first-class `paperboy_get_open_tracking` and `paperboy_update_open_tracking` MCP tools. Set `PAPERBOY_PUBLIC_URL` and a dedicated Base64-encoded 32-byte `PAPERBOY_OPEN_TRACKING_SIGNING_KEY` before enabling it.

When enabled, queue creation adds one signed first-party pixel to future HTML messages and snapshots that choice on the message. Plain-text messages remain untracked. The public pixel route always returns the same uncacheable transparent GIF; valid repeated requests create at most one `opened` event and invalid requests reveal no message state. The event contains no recipient, IP address, user agent, or provider payload. A fetch may come from a mail security scanner, privacy proxy, or prefetcher, so it does not prove a person read the message.

The pixel is part of provider-neutral stored HTML before delivery. Self-hosted SMTP and Cloudflare Email Service therefore receive the same signed URL and body while Cloudflare remains responsible for its provider-owned DKIM and ARC signatures. Events are stored and exposed in UTC; the console formats them in each user's chosen IANA timezone. Rotating the signing key invalidates outstanding pixels. See the [open-tracking privacy, API, MCP, timezone, and Cloudflare guide](docs/open-tracking.md).

## Click tracking

Click tracking is a per-domain setting and is off by default. Owners and admins toggle it per sending domain in the Organization console, with an optional tracking subdomain. From the next email on, every tracked link uses that subdomain instead of the public URL, so make it reach PaperBoy first, for example as a second custom domain of the Worker. PaperBoy does not check this, and links in mail already sent cannot be repaired. It reuses the `PAPERBOY_PUBLIC_URL` origin and `PAPERBOY_OPEN_TRACKING_SIGNING_KEY` already required for open tracking; no additional secrets are needed.

When enabled on the sending domain, queue creation rewrites each absolute http(s) link in future HTML messages through a signed first-party `/c/:messageId/:signature?u=` redirect and snapshots that choice on the message. Plain-text messages are never rewritten, and default sends leave hrefs untouched. Following a valid link records at most one `clicked` event per message, emits `email.clicked` through the same signed webhook path, then redirects with HTTP 302. Invalid or untracked links return 404 without revealing message state. Rotating the signing key invalidates outstanding click links.

## Console test send

The signed-in console at `/app/send` lets owners and admins compose one provider test from a verified domain. It enters the same live queue used by `POST /api/v1/emails` and `paperboy_send_email`, including domain/DKIM authorisation, suppressions, organization rate limits, delivery events, and logs. Members can inspect delivery records but cannot queue a console send. Success timestamps render in the signed-in user's timezone; stored and protocol timestamps remain UTC.

This is a real provider check rather than isolated test-sink traffic. A development job runner configured for Mailpit captures it, while a deployment on Workers sends it through its Cloudflare Email Service binding or Amazon SES. Use a safe recipient address.

## Message logs

The signed-in console at `/app/logs` lists every matching message with search, status, sending-domain, inclusive calendar-date, and sort controls. Results page in hundreds; the matching total is always shown. Search matches subject, sender, recipients, and tags. Calendar dates are interpreted in the signed-in user's timezone before indexed tenant-safe D1 queries receive UTC boundaries. Selecting a row opens a drawer with its addresses, headers, body, attachment names, failure, and ordered event timeline without a page reload. HTML renders in a sandboxed frame; attachment bytes, event data, and provider payloads are not shown.

Only organization owners can click **Download MIME (.eml)**. The file is an unsigned reconstruction from the stored semantic message and verified private attachment bytes, not a captured provider transmission. PaperBoy never stores Cloudflare's provider-owned DKIM or ARC headers, so those signatures are intentionally absent; Cloudflare Email Service remains the signing authority when it submits the live message. Admins and members can inspect logs and events but cannot download reconstructed MIME.

The first-class `paperboy_list_delivery_statuses` MCP tool accepts optional `status`, `domainId`, `createdAtFrom`, `createdAtBefore`, and `limit` filters. MCP date bounds are RFC 3339 instants and remain UTC; tenant and environment come only from the API key. `paperboy_get_delivery_status` and `paperboy_list_message_events` expose the same delivery state and safe timeline without recipients, bodies, event data, provider payloads, or MIME. REST message detail includes nullable `domain_id` and keeps all timestamps in UTC.

## Send API

`POST /api/v1/emails` accepts a Resend-shaped JSON body and returns the queued message ID:

```sh
curl https://paperboy.example/api/v1/emails \
  -H 'Authorization: Bearer <PaperBoy API key>' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-123-receipt' \
  --data '{
    "from": "PaperBoy <news@mail.example.com>",
    "to": ["reader@example.net"],
    "subject": "Morning edition",
    "html": "<p>Hello</p>",
    "text": "Hello",
    "tags": [{"name": "edition", "value": "morning"}]
  }'
```

```json
{"id":"00000000-0000-4000-8000-000000000000"}
```

`to` accepts one address or an array of up to 50. Optional `reply_to` uses the same shape and becomes the MIME `Reply-To` header, so a support desk can send from a branded address and still collect answers on `reply+{token}@verified-domain`. Optional `cc` and `bcc` use the same address shape; `to`, `cc`, and `bcc` may hold at most 50 recipients combined and suppressed addresses are rejected in any field. Optional `headers` carries up to 50 custom MIME headers; delivery headers such as From, To, Cc, Bcc, Subject, Date, and Message-ID are reserved and rejected with 422. For inline content, provide `subject` and non-empty `html` or `text`. A template send uses `template_id` and optional `data` instead. Tags use `{name, value}` pairs with ASCII letters, numbers, underscores, or dashes. Invalid JSON returns 400. Invalid fields, including missing `from` or `to`, return structured JSON with 422.

Inbound receiving is the inverse path for those plus-addresses. On Cloudflare Workers, the Worker's Cloudflare Email Routing `email` handler parses incoming raw RFC 822 messages, stores them when exactly one live organization owns the envelope recipient domain, discards auto-replies/bounces, and rejects unknown recipients. `POST /api/v1/received-emails` also accepts a raw RFC 822 `email` string or parsed `from`/`to`/`subject`/`html`/`text` with an API key. Live ingest requires at least one recipient domain to be a verified organization sending domain. Identical content is replayed without a second webhook. A configured organization webhook then receives `email.received` with `email_id`, `to`, `from`, and `subject` only; `GET /api/v1/received-emails` lists what arrived and `GET /api/v1/received-emails/:id` returns the stored body. See [inbound receiving](docs/inbound.md).

When a message has HTML but no `text`, PaperBoy derives a plain-text part at delivery so that recipients never get HTML-only mail; the stored message and API responses keep exactly what was sent.

Single sends accept up to 100 private attachments as `{content, filename, content_type}`; `content_type` is derived from the filename when omitted. `content` must be canonical Base64; filenames cannot contain paths or control characters; MIME types use forms such as `application/pdf` or `image/png`. An attachment may carry an optional well-formed Unicode `content_id` CID reference (no ASCII controls U+0000–U+001F or U+007F, spaces, angle brackets, commas, or semicolons); it is delivered inline and can be referenced from HTML as `<img src="cid:your-id">`. Decoded attachment bytes may total at most 10 MiB per message, with an HTTP 413 response above that limit. The batch endpoint intentionally rejects attachments. CIDs containing ASCII controls or lone UTF-16 surrogates now return a field validation error (HTTP 422) before queueing or attachment storage; valid pairs and Unicode labels retain their exact identity without normalization or replacement. Existing stored messages are not rewritten. See [CID Unicode validation](docs/content-id-unicode.md) for SDK representation details.

`content_id` is a logical label preserved with the original HTML in API, storage, and idempotency metadata. MIME delivery and owner downloads map non-ASCII labels and matching CID URLs to bounded deterministic ASCII Content-IDs; ordinary ASCII labels stay unchanged. Cloudflare's structured compatibility payload retains original labels and HTML together. See [inline attachment references](docs/inline-attachments.md) for escaping, supported HTML/CSS contexts, duplicates, and collision handling.

For local storage, set `PAPERBOY_ATTACHMENT_STORAGE_DRIVER=local` and `PAPERBOY_ATTACHMENT_STORAGE_PATH` to a dedicated absolute path on a private volume shared by web and jobs. PaperBoy creates generated blob keys with directory mode `0700` and file mode `0600`.

On Workers, attachments are stored in the private R2 bucket bound as `ATTACHMENTS` (`attachments/<org>/<message>/<attachment>.blob`). The bucket is never public. Attachment downloads (for one hour) and shared emails (for up to 48 hours) use PaperBoy links signed with `PAPERBOY_SHARE_SIGNING_KEY`, a dedicated Base64-encoded 32-byte key such as `openssl rand -base64 32` prints; without it those endpoints answer `503`, and changing it ends every link already issued. D1 stores only attachment metadata, byte size, SHA-256 integrity hash, and the opaque storage key.

A live key can queue only from a domain that is verified: by PaperBoy, with an active DKIM key, or by Cloudflare Email Service or Amazon SES when the organization sends through them. A test key always queues to the isolated `test-sink` mode and cannot become live delivery. Send idempotency is optional through either the `Idempotency-Key` header or JSON `idempotency_key` field; when both are present they must match exactly. Keys are scoped to the authenticated API key, limited to 256 visible ASCII characters, and active for 24 hours from the first accepted message using UTC instants. A repeat is refused like any other send if the recipient has been suppressed since; it never makes a second email. During that window, repeating the same normalized request returns the original ID and a changed body returns 409. After expiry, reuse creates a new message. Replays insert no queue row, consume no rate-limit slot, and never resubmit to SMTP or Cloudflare Email Service. The first-class MCP `idempotencyKey` input uses the same 24-hour service.

For active keys created by older releases, see the [scheduled-email idempotency rollout guide](docs/idempotency-rollout.md). Legacy near/past replay requires a verified creation-time cutoff; new keys always retain the exact requested schedule in their identity.

Read one message with `GET /api/v1/emails/:id` and its ordered lifecycle with `GET /api/v1/emails/:id/events`. Both routes derive organization and `live`/`test` environment from the bearer key; cross-tenant and cross-environment IDs remain hidden as 404. Message detail returns semantic content and safe attachment metadata, never stored attachment bytes, hashes, or storage keys. Events use the bounded `queued`, `scheduled`, `cancelled`, `delivered`, `deferred`, `bounced`, `complained`, `opened`, and `clicked` catalog. `opened` is rejected unless that message persisted explicit tracking opt-in; the organization flag is off by default and valid repeat pixel requests deduplicate to one event.

`POST /api/v1/emails` accepts an optional `scheduled_at` ISO 8601 instant. Future values hold the message until its time and record an `email.scheduled` event alongside `queued`; past values send immediately. List messages with `GET /api/v1/emails?page=&limit=&status=` (page-based, up to 100 per page with summaries and the matching total; `status=failed` finds the ones to send again). Reschedule a still-queued message with `PATCH /api/v1/emails/:id` carrying a new `scheduled_at`; cancel one with `POST /api/v1/emails/:id/cancel`, which marks it `cancelled` so the worker never hands it to the provider. Cancelling or rescheduling after send is rejected with 422. `POST /api/v1/emails/:id/retry` queues an email that failed for good to be sent again; see [Jobs](#jobs).

`POST /api/v1/emails/batch` accepts a bare JSON array of 1 to 100 messages. A fully valid batch returns IDs in input order using the familiar `data` envelope:

```sh
curl https://paperboy.example/api/v1/emails/batch \
  -H 'Authorization: Bearer <PaperBoy API key>' \
  -H 'Content-Type: application/json' \
  --data '[
    {"from":"news@mail.example.com","to":"first@example.net","subject":"First","text":"Hello"},
    {"from":"news@mail.example.com","to":"second@example.net","subject":"Second","text":"Hello"}
  ]'
```

```json
{"data":[{"id":"00000000-0000-4000-8000-000000000001"},{"id":"00000000-0000-4000-8000-000000000002"}]}
```

Each item is validated and queued independently under the same API-key, domain, suppression, and organization rate-limit rules. Inline and template-backed items can be mixed in one batch. Mixed success returns HTTP 207 with each array position containing either `{id}` or a structured `{error}`; valid neighbors are not dropped. If rate limiting affects any item, `Retry-After` reports the window delay; an entirely capped batch returns 429. Invalid envelopes return 422. Send an `Idempotency-Key` of your own with the array: after a lost connection or a partial failure, sending the same array again returns the IDs that were accepted and queues only the emails that were not.

The queue stores semantic `from`, `to`, subject, HTML/text, tags, and private attachment references rather than prebuilt MIME. This leaves Date and DKIM ownership to the selected outbound adapter: a self-hosted SMTP path builds MIME with the stored bytes and leaves signing to the mail server, while Cloudflare Email Sending receives structured Base64 attachments and constructs and signs its provider-managed message without double-signing. This endpoint persists authoritative `queued` rows in D1 and dispatches jobs onto the Cloudflare Queue consumed by the same Worker.

Message and event instants are stored as UTC epoch milliseconds. REST and MCP expose them as RFC 3339 UTC; console presentation uses the signed-in user's IANA timezone, set in Settings.

### OpenAPI, console docs, CLI, and TypeScript SDK

[`openapi.yaml`](openapi.yaml) is the linted OpenAPI 3.1 contract for emails, batch send, templates, audiences, broadcasts, suppressions, rate limits, outbound-provider selection and testing, organization open tracking, its public signed pixel, webhook configuration, and raw-body signature verification. It also records each private operation's first-class MCP equivalent. Validate it with `bun run openapi:lint`.

The signed-in console renders that contract at `/app/docs`. The same document is served at `/openapi.yaml`.

The Rust CLI in [`crates/paperboy`](crates/paperboy) calls the bearer-key routes. Build it with `cargo build --release -p paperboy` and see [CLI usage](docs/cli.md). Keep `PAPERBOY_API_KEY` in the process environment.

The self-contained Go CLI in [`clients/go`](clients/go/README.md) covers the full current API surface with no third-party dependencies. Build it with `cd clients/go && go build -o paperboy .`; it reads `PAPERBOY_URL` and `PAPERBOY_API_KEY` and its command table is tested against `openapi.yaml`.

The handwritten [`@paperboy/sdk`](packages/sdk/README.md) exposes `send()` and `get(id)` over the same HTTP surface using platform `fetch` and no runtime dependencies. Build JavaScript and declarations with `bun run sdk:build`; generated `packages/sdk/dist` output is ignored and must not be committed.

Full generated clients for TypeScript (`@paperboy/openapi`) and PHP (`paperboy/openapi`) live in [`sdks/`](sdks/README.md). They are produced from `openapi.yaml` by `bun run sdk:generate` (Java 17+) and by [`.github/workflows/sdk.yml`](.github/workflows/sdk.yml) whenever that spec changes on a push. Do not hand-edit files under `sdks/typescript` or `sdks/php`.

SDK, CLI, and MCP timestamps remain UTC, with explicit IANA timezones applied only by presentation clients. Self-hosted SMTP and Cloudflare Email Service consume the same provider-neutral queued message; Cloudflare remains responsible for its provider-owned DKIM/ARC signatures.

## Jobs

The same Worker runs jobs. Sends, broadcasts and webhooks are dispatched to the Cloudflare Queue `paperboy-jobs` (dead-letter `paperboy-jobs-dlq`); delays over the Queues 24-hour limit are picked up by a per-minute Cron reconcile, which also re-dispatches anything due and writes the jobs heartbeat that `/app/logs` checks. D1 remains the authoritative message, broadcast, webhook, lease, retry, and delivery state.

Point an uptime monitor at `GET /api/health`, which needs no key. It answers `200` with `{"status":"ok"}`, or `503` with what is wrong: `database` when D1 does not answer, `jobs` when the per-minute cron has stopped, `overdue_email` when an email has been due for more than half an hour and nothing has taken it from the queue, `daily_limit` when emails wait because the provider takes no more today, and `provider` when it cannot be reached, or refuses the account or the sender's domain, and no live email has gone since, and `broadcast` when a live one should be going out and is not: nobody started it for half an hour, it stands still halfway, or PaperBoy holds it back, for example because its API key has been revoked. `migrations` means that this version was deployed without its database migrations: mail may still go out while received mail is put off. `received_mail` means that mail from outside has been put off for a quarter of an hour, because the database is 95% full or something else fails: the senders' servers try again for some days and then give it back. `database_full` comes at 95% of D1's 10 GB, before every write fails. The sign-in page goes on loading through all of them. An email that is refused for what it says or whom it is for raises no alarm: it ends as failed under **Emails**. No webhook tells of it, so an app that must know asks for `GET /api/v1/emails?status=failed`.

SMTP does not work on Cloudflare Workers, where these jobs run: a live send whose provider is SMTP is refused there with a 422. Choose Cloudflare Email Service or Amazon SES for a deployment. The SMTP settings below apply to a runtime with raw TCP sockets.

Set `SMTP_URL` to provide the operator-default SMTP credential. PaperBoy accepts `smtp://` submission and `smtps://` implicit TLS URLs. `SMTP_TLS_MODE` defaults to `required`: an `smtp://` connection must upgrade with STARTTLS or fail safely. `opportunistic` permits a failed upgrade to continue and `disabled` sends plaintext, so use either weaker mode only on a trusted development network. `smtps://` always requires implicit TLS. Inject URL credentials through the deployment secret store; PaperBoy never writes the URL, credentials, or raw relay response to the database, REST, console, MCP, delivery status, or logs.

Each organisation selects a default provider and may override individual sending domains. A new organisation starts on the first provider that can send: SMTP where it is configured, otherwise Cloudflare Email Service, then Amazon SES. The choice is snapshotted on every queued message, so later changes cannot reroute existing mail. Missing credentials fail closed with a clear 422 before a new live row is inserted. If credentials disappear after queueing, the email waits for them through its normal retries and never falls back to another provider. See the [provider contract, secret naming, REST, console, MCP, and Cloudflare guide](docs/outbound-providers.md).

### Mailpit development MTA

The committed development Compose file runs the official Mailpit image with its UI and SMTP listener bound to host loopback:

```sh
docker compose -f compose.dev.yml up --wait mailpit
```

The development values in `.env.example` point SMTP at plaintext Mailpit on `127.0.0.1:1025`; inspect captured messages at [http://127.0.0.1:8025](http://127.0.0.1:8025). Start it with `docker compose -f compose.dev.yml up --wait mailpit`. Stop this isolated service with `docker compose -f compose.dev.yml down`. Do not carry `SMTP_TLS_MODE=disabled` into production.

For a production Postfix, Haraka, or equivalent submission service, use its authenticated `smtp://...:587` endpoint and leave `SMTP_TLS_MODE` unset so STARTTLS is mandatory. An implicit-TLS relay uses `smtps://...:465`.

### Cloudflare Email Service

On Workers, Cloudflare Email Service sends through the `EMAIL` binding and needs no credentials: onboard the sending domain and list it in the deployment settings. Elsewhere it runs over the same hardened SMTP transport. Create an Email Sending token and inject `CLOUDFLARE_EMAIL_SMTP_URL` as `smtps://api_token:<URL-encoded API token>@smtp.mx.cloudflare.net:465`, or retain a Cloudflare-hosted `SMTP_URL` for compatibility. Per-organisation Cloudflare and SMTP secrets use normalized UUID-suffixed names documented in the provider guide. Cloudflare requires the literal username `api_token`, port 465, and implicit TLS; its SMTP submissions enter the same delivery, DKIM/ARC-signing, limits, and log pipeline as its REST API and Workers binding. See Cloudflare's [SMTP reference](https://developers.cloudflare.com/email-service/api/send-emails/smtp/).

### Amazon SES

Amazon SES is a first-class regional SES v2 adapter. It accepts an operator default or per-organisation IAM role/access-key configuration, submits recipient-specific jobs as complete raw MIME with `SendEmail`, stores the returned SES message ID, and exposes `SendBulkEmail` through the provider contract for compatible groups of up to 50. A database-backed quota guard refreshes regional `GetAccount` quotas, reserves recipient capacity across every job process, uses 80% of the observed per-second rate and 90% of the rolling 24-hour allowance, and defers safely when capacity is unavailable without consuming the message retry budget. Connection tests combine `GetAccount` with paginated `ListEmailIdentities` discovery and surface only the region, sandbox/production access, sending-enabled state, and normalized domains whose SES verification is successful and sending is enabled. SES Easy DKIM owns signing on this path.

Configuration-set tags correlate delivery, delay, bounce, and complaint events. Signed SNS uses the per-organisation public callback; EventBridge, REST, and MCP use the authenticated tenant service. Events are idempotent and content-free. Permanent bounces and complaints update the same provider-neutral suppression list checked before future sends. See the [SES credentials, event endpoints, console, REST, MCP, and DNS guide](docs/outbound-providers.md).

PaperBoy still keeps a provider-neutral semantic queue. SMTP builds raw MIME only inside the SMTP adapter. The Workers binding for Cloudflare Email Service uses a separate structured payload, which deliberately omits PaperBoy-owned Date and DKIM headers. Both paths consume the same validated bodies, signed first-party open pixels when the organization opted in, and attachment bytes, so enabling SMTP does not turn the queue or MCP surface into an SMTP-only contract.

Queue messages carry only IDs. Each job re-checks authoritative D1 state before acting. A message job claims one due `queued` message with a single conditional `UPDATE … RETURNING`, changes it to `sending`, and holds a five-minute lease. `sent` and `cancelled` are terminal, and so is `failed` until someone sends the email again. If a Worker invocation dies mid-send, D1 retains the row and reconciliation makes it claimable after lease expiry. Delivery remains at least once: a crash after an external provider accepts a message but before PaperBoy commits `sent` can cause a duplicate, so adapters should use provider idempotency where available.

Transient network failures, HTTP 5xx, and SMTP 4xx return to `queued` after 1 minute, 5 minutes, 30 minutes, then 2 hours. Five failed attempts exhaust the retry budget. SMTP 550 and other permanent errors move directly to `failed`. A provider refusing PaperBoy itself, through missing or rejected credentials or a paused account, is not the email's fault and uses the same retries, so mail survives a credential that is put right within about two and a half hours. Once the cause is fixed, **Send again** on the email in the console, or `POST /api/v1/emails/:id/retry`, queues a failed email with a fresh set of attempts through the provider in use now. It is refused if the sender's domain is no longer allowed or a recipient has since bounced, complained, or unsubscribed. Sanitized error codes and reasons are stored for the console and MCP; message content, recipient addresses, attachments, credentials, and raw provider responses are not returned by those status surfaces.

The job runner routes test keys only to the isolated test sink and routes live messages by their persisted provider identity. The shared contract supports send, optional batch and scheduling operations, connection tests, provider receipts, and event mapping. SMTP, explicit Cloudflare, and Amazon SES identities are live now; Azure fails explicitly until its dedicated adapter lands. Delivery passes one provider-neutral semantic message including verified attachment bytes. SMTP and SES build MIME from that value, while the Cloudflare compatibility assertion also converts that exact value into Cloudflare Email Sending's structured, unsigned REST payload.

Queue creation stores its `queued` event in the same transaction as the message. A successful job transition stores `sent` state and its initial `delivered` event atomically, so self-hosted SMTP, Cloudflare Email Service SMTP, and SES share one event contract. SES configuration-set feedback then adds idempotent `delivered`, `deferred`, `bounced`, or `complained` provider outcomes. Equal event instants use an internal sequence tie-break; REST and MCP timelines remain stable without exposing that sequence.

### Bounce and complaint feedback

PaperBoy ingests bounded RFC 3464 DSNs and RFC 5965 ARFs through `bun run feedback:ingest` or the first-class `paperboy_ingest_feedback` MCP tool. Permanent `5.x.x` bounces and complaints add organization suppressions; transient `4.x.x` bounces do not. Future single, batch, broadcast, HTTP, and MCP sends reject suppressed recipients with `recipient_suppressed` before queue insertion. Raw reports are never stored, exact replays are idempotent, events and signed webhooks contain no recipient or report content, and every timestamp remains UTC.

For self-hosted SMTP, set `PAPERBOY_BOUNCE_ADDRESS` and route that address to the protected Postfix stdin hook. PaperBoy adds a stable correlation header and requests failure/delay DSNs. Cloudflare Email Sending instead owns its `cf-bounce` return path and provider suppression pipeline; do not replace it. Cloudflare SMTP delivery still emits through the same PaperBoy event/webhook path. See the exact [Postfix and Cloudflare feedback guide](docs/feedback.md).

### Suppression list

The console, REST API, and first-class MCP tools manage the same organization suppression list. Owners and admins can create, update, remove, and atomically import UTF-8 CSV records; members can read them. Search and reason filters expose manual, unsubscribed, permanent-bounce, and complaint entries with console timestamps in the signed-in user's timezone and protocol timestamps in UTC.

REST provides `GET`/`POST /api/v1/suppressions`, `GET`/`PATCH`/`DELETE /api/v1/suppressions/:suppressionId`, and `POST /api/v1/suppressions/import` with `Content-Type: text/csv`. CSV is bounded to 1 MiB and 5,000 rows, validates fully before mutation, and keeps the strongest reason across duplicates. The matching MCP tools expose the same CRUD/import services without accepting an organization ID.

Suppression checks happen before queue insertion, so blocked recipients never reach SMTP, Cloudflare Email Sending, or a future adapter. PaperBoy's list complements Cloudflare's independent `cf-bounce` and provider suppression controls; removing a PaperBoy record does not bypass a Cloudflare provider suppression. See [suppression API, CSV, MCP, and Cloudflare behavior](docs/suppressions.md).

## Signed webhooks

Webhook URLs must be HTTPS and may not target loopback, private (RFC 1918/ULA), link-local, CGNAT, metadata, multicast or reserved addresses, checked both when the URL is saved and against the resolved address before each delivery. Operators who intentionally deliver to internal services set `PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS=true`; restrict worker egress as well, since DNS can change between the check and the connection.

Owners, admins, and agency members manage endpoints on the console's **Webhooks** page, which also shows each endpoint's recent events, why any failed, and a way to send a failed one, or all of them, again. `POST /api/v1/webhooks` adds an endpoint; an organization that needs only one can use `PUT /api/v1/webhooks` or `paperboy_configure_webhook`, which create it or change its address, and refuse once there are several:

```sh
curl -X PUT https://paperboy.example/api/v1/webhooks \
  -H 'Authorization: Bearer <PaperBoy API key>' \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://hooks.example.com/paperboy"}'
```

First creation returns a generated `whsec_...` `signing_secret`. Store it immediately in the receiver's secret manager: PaperBoy keeps only a context-bound AES-256-GCM envelope and `GET /api/v1/webhooks` never returns either raw or encrypted secret. Reconfiguring the URL preserves the existing secret and returns `signing_secret: null`; events still waiting to be delivered go to the new URL. If a secret may have leaked, **Replace signing secret** on the console's **Webhooks** page makes a new one, which signs everything sent from then on. Set the same `PAPERBOY_WEBHOOK_ENCRYPTION_KEY` to a dedicated Base64-encoded 32-byte key in every web, MCP, and job process; do not reuse the DKIM key. Without it, webhook delivery jobs remain queued.

Each event POST carries `webhook-id`, `webhook-timestamp`, and `webhook-signature`. The signature is `v1,<Base64 HMAC-SHA256>` over the exact raw UTF-8 string `<id>.<Unix-seconds timestamp>.<body>`, keyed by the Base64-decoded portion after `whsec_`. Verify the raw body before JSON parsing, compare in constant time, and reject timestamps outside a five-minute tolerance. The format follows Svix's [white-labelled signing contract and manual verification algorithm](https://docs.svix.com/receiving/verifying-payloads/how-manual).

The stable event ID remains unchanged across retries; attempt timestamp and signature change. Any 2xx response completes delivery. Network failures and 408, 429, and 5xx responses retry after 1 minute, 5 minutes, 30 minutes, and 2 hours, then every 4 hours; the event fails after 11 attempts, more than a day after the first. 3xx and other 4xx responses fail without retry. `POST /api/v1/webhooks/:webhookId/events/:eventId/replay` delivers a failed event again. D1 leases make abandoned attempts reclaimable, with the same at-least-once caveat as email delivery.

Outbound delivery bodies contain only `type`, UTC `created_at`, and `data.email_id` plus `data.environment`. Inbound `email.received` also includes `to`, `from`, and `subject` so a support desk can match `reply+{token}@domain` without receiving the body in the webhook; fetch the stored content with `GET /api/v1/received-emails/:id`. Message content, attachments, credentials, and provider payloads stay out. SMTP, Cloudflare Email Service, and future adapters emit through the same transactionally queued event path. Production configuration accepts HTTPS only. Plain HTTP is restricted to `localhost`/loopback receivers outside production for local validation.

## Email templates

Templates are organization-owned records with a case-insensitively unique name, subject, at least one of HTML or plain text, and an explicit `required_variables` list. Owners and admins manage them in the console; members can read and preview them. The console formats template timestamps in the signed-in user's timezone. REST timestamps and MCP timestamps are RFC 3339 UTC.

The bearer-key REST surface is:

- `GET /api/v1/templates` and `POST /api/v1/templates`
- `GET`, `PATCH`, and `DELETE /api/v1/templates/:templateId`
- `POST /api/v1/templates/:templateId/preview` with `{ "data": { ... } }`
- `POST /api/v1/templates/:templateId/publish` and `POST /api/v1/templates/:templateId/duplicate`

A new template is a draft. Publish it before sending with it; a draft returns `template_not_published`. Later edits to a published template take effect on the next send, so duplicate it to work on a change in private.

REST tenant context always comes from the key. Template CRUD also re-checks the key creator's current organization membership and role. A missing or cross-organization template returns 404; duplicate names return 409. API responses never accept a caller-supplied organization ID.

Template variables use dotted double braces such as `{{reader.name}}`. PaperBoy deliberately supports no helpers, sections, expressions, triple braces, or executable template code. Data must be a bounded JSON object containing nested objects and scalar values; arrays and prototype-sensitive keys are rejected. HTML substitutions are escaped, while subject and plain-text substitutions remain text. Missing optional variables render as empty text. Missing required variables are listed by preview and return `missing_template_variables` with field-level details from send; they never silently queue a partial message.

The dedicated console preview route opens with generated sample JSON and renders without a full document navigation. It never queues or sends mail. HTML preview runs in a sandboxed iframe with scripts, form submission, top-level navigation, and credentialed same-origin access blocked. Authored HTTP(S), blob, and data images load with referrers suppressed. Rendered subject, plain text, source, and every missing required path remain visible outside the frame.

Queue a template through the single or batch send API with the normal envelope fields plus `template_id` and optional `data`:

```json
{
  "from": "PaperBoy <news@mail.example.com>",
  "to": "reader@example.net",
  "template_id": "00000000-0000-4000-8000-000000000000",
  "data": {"reader": {"name": "Ada"}}
}
```

Do not combine `template_id` with inline `subject`, `html`, or `text`. PaperBoy resolves and validates rendered content before calculating idempotency or persisting the message. The stored queue record therefore contains the exact semantic content delivered later. SMTP MIME and Cloudflare Email Sending's structured payload are built from that same rendered subject, HTML, and text; Cloudflare remains responsible for its own Date and DKIM signature.

### Audiences, contacts, and broadcasts

Audiences are organization-owned collections of permission-based contacts without an application-level audience or contact-count cap. Owners and admins manage them; members can read them. REST provides:

- `GET`/`POST /api/v1/audiences`
- `GET`/`PATCH`/`DELETE /api/v1/audiences/:audienceId`
- `GET`/`POST /api/v1/audiences/:audienceId/contacts`
- `GET`/`PATCH`/`DELETE /api/v1/audiences/:audienceId/contacts/:contactId`
- `POST /api/v1/audiences/:audienceId/contacts/import` with `Content-Type: text/csv`

Each contact stores normalized `email`, optional `name`, and UTC `unsubscribed_at`. CSV accepts UTF-8 with an `email` header and optional `name`, at most 1 MiB per request and without a row-count cap. Repeated imports can grow an audience without a PaperBoy contact-count cap. The complete file validates before mutation, duplicate rows resolve deterministically, and replays report unchanged contacts. Import only recipients who gave permission; PaperBoy has no purchased-list marketplace.

`POST /api/v1/broadcasts` sends one stored template now to a snapshot of one audience's active contacts:

```json
{
  "name": "Morning edition",
  "from": "Newsroom <news@example.com>",
  "template_id": "00000000-0000-4000-8000-000000000000",
  "audience_id": "00000000-0000-4000-8000-000000000001"
}
```

Send an `Idempotency-Key` header of your own with it (`idempotencyKey` over MCP): after a lost connection, a retry with the same key returns the first broadcast instead of sending to everyone again. Creation snapshots the template and active contacts, then begins enqueueing immediately. Template data exposes `name`, `email`, `contact.name`, `contact.email`, and `unsubscribe_url`. PaperBoy appends an unsubscribe footer to every available body format when the stored template omitted that variable. Before each recipient is enqueued, PaperBoy checks `unsubscribed_at`, the organization-owned `email_suppressions` table, the shared organization rate limit, and whether the originating API key remains active. Suppressed addresses never create message rows and are counted separately; key revocation pauses the broadcast, and a reached rate limit holds it until the window resets, without failing the pending recipient. Broadcasts use the same organization open-tracking flag, per-domain click-tracking flag, and provider-neutral queue as single and batch sends. When opted in, HTML recipients receive one signed open-tracking pixel and signed click-tracking redirects.

Set `PAPERBOY_PUBLIC_URL` to the stable externally reachable origin and `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY` to a dedicated Base64-encoded 32-byte key in every web and MCP process that can create broadcasts. Opening `/unsubscribe?token=...` is read-only so mail scanners cannot opt a contact out. Explicit confirmation verifies the HMAC-SHA256 PaperBoy token, sets `unsubscribed_at` for that address across the organization's audiences, and creates an `unsubscribed` suppression in one transaction. Tokens intentionally remain valid for old mail; rotating the signing key invalidates outstanding links.

The signed URL and rendered footer are part of the provider-neutral semantic body before queue insertion. SMTP and Cloudflare Email Sending therefore receive the same unsubscribe behavior; PaperBoy does not replace or bypass Cloudflare's independent `cf-bounce` and provider suppression pipeline. See [audience, CSV, unsubscribe, MCP, timezone, and Cloudflare behavior](docs/audiences.md).

Progress is available from uncapped `GET /api/v1/broadcasts` and `GET /api/v1/broadcasts/:broadcastId`. `PATCH /api/v1/broadcasts/:broadcastId` updates a scheduled broadcast that has not reached anyone yet; changing its audience or template atomically replaces the corresponding frozen snapshot, and changing `scheduled_for` reschedules its queued job. Use `POST` on `/pause`, `/resume`, or `/cancel` beneath that broadcast URL. PaperBoy pauses a broadcast by itself when its sender domain is no longer accepted or its creator may no longer send, and tries again every five minutes while its settings or the provider prevent sending; `hold_reason` says which, and nobody still pending is skipped. Pause takes effect after an already-processing recipient; resume handles pending recipients; cancel irreversibly marks pending recipients cancelled so they cannot be claimed. A broadcast's `failed` counts what PaperBoy could not queue. Emails that the provider fails later have the status `failed` themselves; the console shows how many each broadcast has, and sends those again that failed because the provider could not be reached, or refused the account or the sender's domain. Whoever has opted out or been deleted since is left out. Responses expose counts and the source audience ID, never contact addresses or rendered bodies. REST timestamps are RFC 3339 UTC; the console renders them in the signed-in user's timezone.

## Sending domains

Cloudflare Email Service and Amazon SES verify sender domains, and sign what they send, themselves. **PaperBoy does not sign mail itself yet:** it makes, checks, and rotates a DKIM key for each domain, but no way of sending uses it, so a self-hosted mail server has to sign what it relays. To prove that a domain is yours, for receiving mail or for sending over SMTP, add it with the MCP tool `paperboy_create_domain` to get exact ownership, SPF, and DKIM TXT records, plus starter DMARC guidance, and check them with `paperboy_verify_domain`. PaperBoy checks DNS from the application host. Ownership, SPF, and an active DKIM selector must match before the domain becomes verified; a later failed check returns it to pending so live delivery cannot continue on stale state.

The default SPF value is `v=spf1 mx ~all`. Operators whose outbound host is not authorised by the domain's MX records must set `PAPERBOY_SPF_RECORD` to their exact policy before adding or checking domains. Publish only one SPF record at each owner name. The [DNS operator guide](docs/dns.md) gives exact direct-IP, Cloudflare Email Routing, Cloudflare Email Sending, and staged DMARC instructions; authenticated MCP clients can read the identical guide at `paperboy://docs/dns`.

Set `PAPERBOY_DKIM_ENCRYPTION_KEY` to a base64-encoded 32-byte random value before adding domains or managing DKIM. For example, generate it in the deployment secret store with `openssl rand -base64 32`; do not put the result in source control, command-line arguments, or logs. PaperBoy stores each RSA private key in D1 inside a context-bound AES-256-GCM envelope. Console, API, and MCP responses expose only selector/public DNS material.

Rotation is staged: the active selector stays in place while the replacement is pending. A DNS check activates the replacement only after its public key resolves, moves the old selector to retiring, and keeps both DNS instructions visible. Finalising rotation destroys the retiring encrypted private key. Stored lifecycle instants are UTC; console presentation uses the signed-in user's IANA timezone, set in Settings.

### Cloudflare Email compatibility

Cloudflare DNS and [Email Routing](https://developers.cloudflare.com/email-service/configuration/domains/) can coexist with PaperBoy's selectors. PaperBoy selectors start with `pb` and do not collide with Cloudflare's `cf-bounce` or `cf2024-1` selectors. Keep both providers' DKIM TXT records. If Email Routing manages the root SPF record, merge PaperBoy's sending mechanism into a single record; for an MX-authorised PaperBoy MTA the value is `v=spf1 mx include:_spf.mx.cloudflare.net ~all`. Set that complete value in `PAPERBOY_SPF_RECORD`; never publish two `v=spf1` records.

[Cloudflare Email Sending](https://developers.cloudflare.com/email-service/reference/headers/) supports two compatible PaperBoy boundaries. Its REST API uses structured messages, so PaperBoy's Cloudflare payload builder omits prebuilt Date and DKIM headers, maps verified stored files to Base64 `attachments`, and enforces Cloudflare's lower 5 MiB total-message limit before a provider request. Its authenticated SMTP endpoint accepts the SMTP adapter's raw MIME over implicit TLS and then applies Cloudflare-managed DKIM/ARC signing. A self-hosted MTA remains responsible for signing its own SMTP submissions. PaperBoy never sends its encrypted private key to Cloudflare. This keeps every path valid without double-signing or leaking private material.

Shared delivery policy blocks live keys unless the normalized From domain is verified in that key's organization or by the provider it sends through. Test keys always resolve to the isolated test sink and never bypass into live delivery.

## MCP server

PaperBoy exposes the same organization-safe application services to agents through two MCP transports:

- Streamable HTTP at `https://<paperboy-host>/api/mcp`
- stdio with `bun run mcp:stdio`

Streamable HTTP clients must send `Authorization: Bearer <PaperBoy API key>`. Local stdio clients provide `PAPERBOY_LOCAL_DATABASE_PATH` and `PAPERBOY_API_KEY` through the child process environment:

```json
{
  "mcpServers": {
    "paperboy": {
      "command": "bun",
      "args": ["--cwd", "/absolute/path/to/PaperBoy", "run", "mcp:stdio"],
      "env": {
        "PAPERBOY_LOCAL_DATABASE_PATH": "/absolute/path/to/paperboy.sqlite",
        "PAPERBOY_API_KEY": "<injected PaperBoy API key>",
        "PAPERBOY_LIVE_RATE_LIMIT_PER_MINUTE": "60",
        "PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE": "600",
        "PAPERBOY_DKIM_ENCRYPTION_KEY": "<injected base64-encoded 32-byte key>",
        "PAPERBOY_WEBHOOK_ENCRYPTION_KEY": "<injected different base64-encoded 32-byte key>",
        "PAPERBOY_UNSUBSCRIBE_SIGNING_KEY": "<injected dedicated base64-encoded 32-byte key>",
        "PAPERBOY_PUBLIC_URL": "https://paperboy.example",
        "PAPERBOY_ATTACHMENT_STORAGE_DRIVER": "local",
        "PAPERBOY_ATTACHMENT_STORAGE_PATH": "/var/lib/paperboy/attachments"
      }
    }
  }
}
```

Inject secrets through the agent runtime's secret or environment facility. Do not put keys in tool arguments, URLs, command-line arguments, source control, or logs.

The contract exposes capability/account context plus first-class rate-limit settings, audience/contact CRUD and CSV import, single/batch sending, received-mail list/get with attachments, delivery-status list/get, ordered message-event timelines, signed webhook get/configure, invitation list/invite/withdraw, template list/get/create/update/delete/preview, broadcast list/get/create/update/pause/resume/cancel, domain list/create/verify/delete, and DKIM setup/rotate/finalise tools. Authenticated resources cover configuration, operator safety, rate limits, audiences, job operation, signed webhook verification, templates, broadcasts, suppressions, and DNS. Rate-limit and audience/contact tools never accept an organization ID; destructive deletions require explicit confirmation. `paperboy_list_delivery_statuses` and `paperboy_get_delivery_status` expose attempts, state times, and sanitized failures without recipients or message content. `paperboy_list_message_events` exposes the ordered lifecycle without recipients, content, event data, provider payloads, or the internal sequence. `paperboy_get_webhook` omits all secret material; `paperboy_configure_webhook` returns a signing secret only when first creating the endpoint. `paperboy_list_invitations` lists pending membership invitations; `paperboy_invite_member` queues the same live invite email as the console and returns the message ID, not the email body; `paperboy_revoke_invitation` stops the emailed link working. `paperboy_preview_template` renders sample JSON and lists missing required variables without queueing or sending mail. Broadcast tools accept an audience ID without a PaperBoy recipient-count cap, list every organization broadcast, and expose aggregate progress without returning contact addresses or message bodies; cancellation requires explicit confirmation. `paperboy_send_email` accepts inline content or `template_id` plus `data`, as well as the same private Base64 attachments as HTTP, but never returns message or attachment content. `paperboy_send_email_batch` preserves input order, reports per-item failures, supports template-backed items, and rejects attachments. Every tool schema carries `paperboy/schemaVersion`. Tenant context comes from the key; callers cannot select another organization. Rate-limit, template, audience, contact, broadcast, delivery, webhook, invitation, domain, and DKIM reads or mutations re-read the key creator's current membership and role. MCP protocol timestamps are RFC 3339 UTC and identify `UTC` explicitly. DKIM output contains public DNS material and lifecycle metadata only.

HTTP checks revocation on every request. Stdio checks at startup and before every tool call; after revocation, reconnect with a newly issued key. Tool schemas and non-tenant documentation may remain discoverable on an already-open stdio connection, but tenant operations fail immediately.

## What v1 does

Send transactional mail through an API that looks familiar if you have used Resend: API keys, domains, templates, events, webhooks. You run the MTA. PaperBoy does not sell you someone else's SMTP.

## What v1 does not do

- Not a marketing ESP with drag-and-drop campaigns as the core
- Not a closed hosted SaaS
- No third-party send vendor as the default path

## Local test prerequisites

Install the PHP CLI before running `bun run test`; the generated PHP SDK regression tests invoke `php`. CI uses PHP 8.3.

Unit tests run on Bun, which accepts some things the Workers runtime and D1 do not. After building, run the production bundle on workerd with local bindings:

```sh
bun run build:vinext
bun run test:worker
```

It sends mail, runs a broadcast, delivers a signed webhook, verifies a domain, receives mail, and renders the console. Outbound requests are intercepted, so nothing leaves the machine. `bun run test:responsive` uses the same setup to open every console page in Chromium at five widths and fail on overflow, broken words, accessibility problems, or browser errors. `bun run test:sign-in` signs in by password, authenticator code, recovery code, trusted device, passkey, and invitation.

## License

[MIT](LICENSE)
