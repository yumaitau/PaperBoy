# Outbound providers

PaperBoy keeps the public `POST /api/v1/emails` payload Resend-shaped while making delivery routing an organisation setting. SMTP, Cloudflare Email Service, Amazon SES, and Azure Communication Services Email are stable provider identities behind one contract. Test API keys always use the isolated `test-sink` identity.

## Routing and queue snapshots

Each organisation has one default live provider. A sending domain may inherit it or override it. PaperBoy resolves the effective provider only after validating the live key, a sender domain verified by PaperBoy or by the provider, suppressions, and provider readiness. The resolved provider is stored on the message in the same queue transaction.

Changing a default or domain override affects future messages only. Existing queued messages retain their provider, PaperBoy message ID, event names, retry state, and webhook contract. PaperBoy never silently falls back to SMTP when another provider is unavailable.

The provider contract includes:

- one-message send and an optional batch method;
- an optional scheduling method, advertised only when the adapter implements it;
- provider connection testing;
- provider-event mapping into PaperBoy `delivered`, `deferred`, `bounced`, and `complained` events;
- a safe provider message-ID receipt for private correlation.

Amazon SES is a live SES v2 delivery and event adapter. Azure remains a selectable contract identity for its dedicated card; selecting Azure before its adapter exists returns an explicit `provider_adapter_unavailable` 422 response.

## Secrets and readiness

Provider selection is stored in D1. Credentials are not. The web, MCP, and job invocations resolve credentials only from operator-injected environment secrets, Worker bindings, or the AWS workload role. REST, console, MCP, delivery status, and logs expose readiness and credential scope (`organization` or `operator-default`), never a value or secret reference.

`SMTP_URL` remains the operator-default SMTP credential. A per-organisation SMTP secret overrides it with:

```text
PAPERBOY_SMTP_URL_<NORMALIZED_ORGANIZATION_UUID>
```

Normalize the UUID by replacing dashes with underscores and uppercasing it. Optional per-organisation SMTP controls use the same suffix:

```text
PAPERBOY_SMTP_TLS_MODE_<NORMALIZED_ORGANIZATION_UUID>
PAPERBOY_BOUNCE_ADDRESS_<NORMALIZED_ORGANIZATION_UUID>
```

### Who may use the operator's credentials

> [!IMPORTANT]
> Everybody who signs up or accepts an invitation also gets a workspace of their
> own. Unless you say otherwise, **every workspace may use the operator's
> credentials**: it can send as any domain in
> `PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS` or in the operator's Amazon SES
> account, and add such a domain to receive its mail. That includes somebody you
> have removed from your organisation, who keeps their own workspace.

If you do not trust all of them with your domains, list the organisations that
may, by ID and separated by commas:

```text
PAPERBOY_OPERATOR_PROVIDER_ORGS=<organization UUID>,<organization UUID>
```

Set it as a Worker secret, so that a deployment leaves it alone. For every other
organisation the operator's providers count as not configured, both for
sending and for incoming mail. Credentials of its own still work. An organisation
that has verified a domain in DNS gets the mail for it whatever others have added.

Missing or malformed credentials fail before queue insertion with a clear 422. They do not consume a rate-limit slot. If credentials are removed after queueing, the job tries the message again for as long as any other temporary fault and then fails it, saying why; it does not reroute it.

## Cloudflare Email Service

Cloudflare Email Service is a first-class selectable provider. On Cloudflare Workers it uses the `EMAIL` `send_email` binding with structured payloads for sender domains listed in `PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS`; outside Workers it uses the hardened SMTP transport. Set its operator-default SMTP secret separately:

```text
CLOUDFLARE_EMAIL_SMTP_URL=smtps://api_token:<URL-encoded-token>@smtp.mx.cloudflare.net:465
```

The per-organisation form is:

```text
PAPERBOY_CLOUDFLARE_EMAIL_SMTP_URL_<NORMALIZED_ORGANIZATION_UUID>
```

### Bounces and complaints

Cloudflare reports what happens after it accepts a message through a [Queues event subscription](https://developers.cloudflare.com/queues/event-subscriptions/). The Worker already consumes `paperboy-jobs` and understands these events, but nothing arrives until you subscribe each sending domain. This needs Wrangler, since `cf` cannot subscribe to email events yet:

```sh
bunx wrangler queues subscription create paperboy-jobs \
  --source email.sending --zone-id <zone-id> --domain mail.example.com \
  --events message.bounced,message.complained,message.deferred,message.failed,message.rejected
```

Without it, mail that bounces after acceptance stays `delivered`, no webhook reports it, and the address is not suppressed. With it, PaperBoy records a `bounced`, `complained`, or `deferred` event, sends it to your webhooks, and suppresses the address after a hard bounce or a complaint. `message.failed` and `message.rejected` become `bounced` with an undetermined type, as the message did not arrive. PaperBoy records `delivered` itself, so `message.delivered` is ignored and not worth subscribing to.

Events are matched by the ID that Cloudflare returned for the message, and repeated or unrelated ones are ignored. Cloudflare does not document that the two IDs are the same, so send to an address that bounces after subscribing, and check that the message shows it.

Two limits of the binding differ from the other providers. It takes a single Reply-To address, so only the first `reply_to` is used. It also refuses a whole message over one [custom header it does not allow](https://developers.cloudflare.com/email-service/reference/headers/): names that begin with `X-` and a fixed list of others are accepted. Such a message ends as `failed` with `cloudflare_e_header_not_allowed`.

For compatibility, an `SMTP_URL` whose exact host is `smtp.mx.cloudflare.net` also satisfies Cloudflare readiness. Explicit Cloudflare selection enforces the literal `api_token` username, implicit TLS, port 465, and the provider host. PaperBoy does not apply its self-hosted bounce address to that route. Cloudflare remains the final DKIM, ARC, return-path, and provider-suppression authority.

Cloudflare SMTP submissions are rejected locally if the complete MIME message exceeds Cloudflare's 5 MiB limit. The adapter also maps Cloudflare Email Sending's structured `message.bounced`, `message.complained`, and `message.deferred` subscription payloads into the stable PaperBoy event names without retaining recipient, subject, or raw SMTP-response fields.

## Amazon SES

Amazon SES uses the regional SES v2 API. `SendEmail` receives a complete raw MIME message, so attachments, text/HTML alternatives, the stable PaperBoy header, and the stored semantic content remain identical to SMTP. PaperBoy supplies the selected configuration set plus a `paperboy_message_id` message tag and stores the `MessageId` returned by SES. SES Easy DKIM remains the signing authority; PaperBoy does not add a second DKIM signature on this path.

The provider adapter exposes the real `SendBulkEmail` operation for compatible groups of 1–50 messages. Entries may have different recipients, subjects, and body values, but must share one sender, body-part shape, and attachment set because SES bulk content has one common template and attachment collection. Each entry keeps its own PaperBoy ID in replacement headers and tags. A partial SES bulk result fails closed and is not automatically replayed, avoiding duplicate submissions for entries SES already accepted. Current message jobs claim one row at a time and therefore use recipient-specific `SendEmail`; callers that batch at the provider-contract layer receive each bulk entry's SES message ID in input order.

Every SES request passes through a D1 compare-and-set quota guard shared by all PaperBoy job invocations using the same database and credential scope. The adapter refreshes the regional `GetAccount` quota for at most 60 seconds, reserves recipients rather than API calls, schedules at 80% of `MaxSendRate`, and caps rolling 24-hour reservations at 90% of `Max24HourSend`. Capacity deferrals preserve the queue row and do not consume a delivery attempt. SES throttling is treated as a non-consuming transient deferral because SES can accept below its advertised maximum. This guard complements—not bypasses—SES account, identity, reputation, suppression, and recipient-level controls.

Set the operator defaults in the deployment secret store:

```text
AWS_SES_REGION=ap-southeast-2
AWS_SES_CONFIGURATION_SET=paperboy-events
AWS_SES_SNS_TOPIC_ARN=arn:aws:sns:ap-southeast-2:123456789012:paperboy-ses-events

# Choose an IAM role, an access-key pair, or the explicit workload chain.
AWS_SES_ROLE_ARN=arn:aws:iam::123456789012:role/paperboy-ses
AWS_SES_EXTERNAL_ID=operator-generated-external-id
# AWS_SES_ACCESS_KEY_ID=...
# AWS_SES_SECRET_ACCESS_KEY=...
# AWS_SES_SESSION_TOKEN=...
# AWS_SES_USE_DEFAULT_CREDENTIAL_CHAIN=true
```

Every region, event, and credential setting has a per-organisation form. Replace `<ORG>` with the uppercased organisation UUID whose dashes became underscores:

```text
PAPERBOY_AWS_SES_REGION_<ORG>=ap-southeast-2
PAPERBOY_AWS_SES_CONFIGURATION_SET_<ORG>=paperboy-events
PAPERBOY_AWS_SES_SNS_TOPIC_ARN_<ORG>=arn:aws:sns:ap-southeast-2:123456789012:paperboy-ses-events
PAPERBOY_AWS_SES_ROLE_ARN_<ORG>=arn:aws:iam::123456789012:role/paperboy-ses-org
PAPERBOY_AWS_SES_EXTERNAL_ID_<ORG>=operator-generated-external-id
# Or use all of PAPERBOY_AWS_SES_ACCESS_KEY_ID_<ORG>,
# PAPERBOY_AWS_SES_SECRET_ACCESS_KEY_<ORG>, and optional PAPERBOY_AWS_SES_SESSION_TOKEN_<ORG>.
```

When any organisation-scoped credential field exists, PaperBoy resolves the complete credential set only from that scope; it never fills a partial tenant key from operator defaults. The operator's configuration set and topic still apply unless the organisation has its own, so set both for an organisation with an AWS account of its own: a configuration set that its account does not have keeps its mail waiting, and the message says so. If any of `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY`, and `AWS_SES_SESSION_TOKEN` is set, the general `AWS_` ones are not looked at. A role may use an accompanying access-key pair as its source credentials or the workload's default chain. Without a role or static pair, the default chain is accepted only when `AWS_SES_USE_DEFAULT_CREDENTIAL_CHAIN=true` explicitly opts in. Region, role ARN, configuration-set name, topic ARN, and key completeness are validated before a live queue row is inserted.

`POST /api/v1/providers/test` and `paperboy_test_outbound_provider` call SES `GetAccount` and paginate `ListEmailIdentities`. Their safe result reports only region, `sandbox` or `production`, whether sending is enabled, and normalized domain identities whose verification is `SUCCESS` and sending is enabled. The console shows the same verified-domain list in the signed-in user's flow; AWS keys, account identifiers, quota values, unverified identities, individual email identities, and raw provider responses remain hidden. The IAM principal therefore needs `ses:ListEmailIdentities` in addition to its send and `ses:GetAccount` permissions.

### SES events

Create an SES configuration-set event destination for delivery, delivery delay, bounce, and complaint events. PaperBoy accepts either:

- signed Amazon SNS delivery at `POST /api/v1/providers/aws-ses/events/<ORGANISATION_UUID>` with the exact configured topic ARN; or
- an EventBridge API Destination at authenticated `POST /api/v1/providers/aws-ses/events` using a tenant-bound PaperBoy API key.

Configure SNS signature version 2. The public endpoint accepts only the configured topic, validates the AWS-hosted certificate URL and cryptographic signature before parsing the embedded SES message, and handles a valid subscription confirmation automatically. The authenticated REST and `paperboy_ingest_outbound_provider_event` MCP peers use the API key's tenant and current owner/admin role instead. Provider payloads are bounded to 512 KiB and are never stored.

PaperBoy correlates the message tag and SES message ID to exactly one queued organisation message. Provider event replays are idempotent. Delivery creates `delivered`; delivery delay creates `deferred`; a permanent bounce creates `bounced` plus a `bounced` suppression; a complaint creates `complained` plus a `complained` suppression, unless it says `not-spam`, which is the opposite of one. If the address that bounced is not one the message went to, as after forwarding, and the message had a single recipient, that recipient is suppressed. Transient bounces and delays do not suppress. Persisted event data contains safe classifications and counts, never addresses, diagnostics, SMTP responses, subjects, bodies, credentials, or the raw AWS payload.

## Console, REST, and MCP

The signed-in Organisation page shows the default, safe readiness, capabilities, connection-test controls, and each domain override. Timestamps render in the signed-in user's timezone.

REST uses:

- `GET /api/v1/providers` to inspect settings and readiness;
- `PATCH /api/v1/providers` to update `default_provider` and `domain_overrides`;
- `POST /api/v1/providers/test` with only a provider ID.
- `POST /api/v1/providers/aws-ses/events` for API-key-authenticated EventBridge or operator ingestion;
- `POST /api/v1/providers/aws-ses/events/<ORGANISATION_UUID>` for signed SNS only.

MCP peers are `paperboy_get_outbound_providers`, `paperboy_update_outbound_providers`, `paperboy_test_outbound_provider`, and `paperboy_ingest_outbound_provider_event`, plus `paperboy://docs/outbound-providers`. MCP and authenticated REST timestamps stay RFC 3339 UTC. None accepts an organisation ID or credential argument; tenant context comes from the authenticated API key. The organisation ID appears only in the signed-SNS callback URL because SNS cannot supply a PaperBoy bearer key; its signature and configured topic establish the provider trust boundary.
