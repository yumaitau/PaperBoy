# PaperBoy threat model

## Overview

PaperBoy is a multi-tenant transactional email service. Its console, REST API, and Model Context Protocol (MCP) server use the same domain services and authorization rules. Live messages leave through Cloudflare Email Sending, an operator-controlled SMTP service, or Amazon SES; test-key messages remain in the isolated test sink. Cloudflare D1 (SQLite) is the source of truth for tenants, authorization, rate limits, queue state, message metadata, and delivery events. Attachment bytes live in a private Cloudflare R2 bucket (or, for local development, an operator-controlled private filesystem).

This model covers the maintained repository implementation. It focuses on API keys, sessions, DKIM material, SMTP, Cloudflare, and AWS credentials, provider-event authenticity, webhook secrets, attachment storage, outbound delivery, MCP, CI, and date/time handling. It is a design and operations boundary, not a claim that secret scanning or application controls can compensate for a compromised host, database administrator, provider account, source-control account, or mail transfer agent (MTA).

Security invariants:

- Tenant and `live`/`test` environment come from the authenticated session or API-key principal, never a caller-supplied organization ID. REST and MCP enforce the same boundary.
- A live message requires a sender domain that PaperBoy verified for the organization, with active DKIM state, or that the organization's own provider account or the operator's Cloudflare settings report as verified. Every workspace may use the operator's settings unless `PAPERBOY_OPERATOR_PROVIDER_ORGS` lists those that may, and everybody with an account has a workspace. A test key cannot select a live provider.
- Stored instants and REST/MCP timestamps are UTC. Calendar boundaries and console presentation default to `Australia/Sydney` and honor each user's persisted validated IANA timezone preference, while authorization, rate-limit, idempotency, and scheduling enforcement always use explicit UTC instants so process-local time cannot silently change behavior.
- Raw API keys and webhook secrets are returned only at creation. API-key hashes and context-bound encrypted DKIM/webhook material are stored instead of plaintext secrets.
- Cloudflare structured messages omit PaperBoy-owned `Date`, DKIM, and ARC headers. Cloudflare remains the signing authority. Self-hosted SMTP signs only in the self-hosted path.
- Amazon SES receives unsigned raw MIME and owns Easy DKIM. Signed SNS or authenticated EventBridge events must correlate both the PaperBoy UUID and SES message ID before they can create events or suppressions.
- Attachments are private, root-confined, integrity-checked blobs. Public APIs and MCP expose metadata, not bytes, hashes, or storage keys.
- Queue creation, rate limiting, and idempotency decisions execute as atomic D1 batches. Delivery remains at least once.
- Fork pull requests never execute the CI workflow. Secret scanning runs against full Git history before dependency installation or repository code execution on an ephemeral GitHub-hosted ARM64 runner.

## Threat Model, Trust Boundaries, and Assumptions

### Protected assets

- PaperBoy bearer API keys, Better Auth sessions and secret, and MCP process credentials.
- DKIM private keys; webhook signing secrets; webhook/DKIM encryption keys; unsubscribe and open-tracking signing keys.
- SMTP usernames/passwords, Cloudflare Email Service API tokens, and AWS access keys, session tokens, IAM role configuration, and external IDs injected through operator-default or per-organization provider variables.
- D1 tenant, membership, domain, recipient, template, message, event, suppression, authoritative queue, and idempotency data.
- Cloudflare Queues (`JOBS`) dispatch wake-up messages and per-minute Cron reconciliation state (D1 remains authoritative).
- Private attachment bytes and their integrity metadata.
- Sending-domain DNS, DKIM/SPF records, provider account, IP/domain reputation, and suppression state.
- CI runner registration tokens, the runner host, Docker socket, repository credentials, and release integrity.
- Per-user IANA timezone presentation (validated against the runtime's zone list) and UTC timestamps used for calendar filters, limits, schedules, logs, and signatures.

### Actors and boundaries

| Boundary | Trust granted | Data crossing it |
| --- | --- | --- |
| Public browser or mail client to Next.js | Untrusted until Better Auth validates a server session; password sessions may require TOTP/recovery verification and passkeys require a matching HTTPS WebAuthn origin/RP ID; signed pixels remain public untrusted input | Auth input, WebAuthn ceremonies, unsubscribe tokens, signed pixel paths, console requests |
| REST or HTTP MCP client to PaperBoy | Untrusted until a bearer key is parsed, hashed, matched, and checked for revocation | JSON/MCP arguments, API key, idempotency key |
| Local MCP stdio client to PaperBoy | The launching operator controls its environment and process boundary | Local SQLite path (`PAPERBOY_LOCAL_DATABASE_PATH`), PaperBoy API key, feature secrets, MCP messages |
| PaperBoy services to D1 | Database and Cloudflare account administrators are trusted infrastructure | Tenant data, encrypted secret envelopes, queue state, timestamps |
| Web/jobs to attachment storage | Private R2 bucket (`ATTACHMENTS` binding) or local volume, encryption, permissions, and backups are trusted infrastructure | Private attachment bytes and generated storage keys |
| Web/jobs to Cloudflare Queues | Cloudflare Queues binding (`JOBS`) and dead-letter queue are trusted infrastructure; D1 remains authoritative | Bounded job wake-up IDs and entity UUIDs; no email bodies, recipients, credentials, or attachment bytes |
| Console/REST/MCP to provider settings | Current tenant membership and role are rechecked; secret values are never accepted | Provider IDs, safe readiness, domain overrides, UTC timestamps |
| Jobs to self-hosted SMTP/MTA | Operator must enforce authentication, relay policy, TLS, egress, and reputation controls | Secret-store credentials and raw MIME, optionally PaperBoy DKIM-signed |
| Jobs to Cloudflare Email Service | Cloudflare account, Workers `EMAIL` binding or API token, TLS endpoint, and provider controls are trusted | Structured Workers binding payload or SMTP MIME; Cloudflare owns final DKIM/ARC and `cf-bounce` behavior |
| Jobs to Amazon SES v2 | AWS account, region, least-privilege IAM credentials, verified identities, configuration set, and SES controls are trusted | Raw MIME or compatible bulk template data; SES owns final Easy DKIM and returns provider message IDs |
| Amazon SNS to public SES callback | Untrusted until the exact per-organization topic, AWS-hosted certificate URL, and cryptographic SNS signature validate | Bounded SNS envelope and embedded SES event; no PaperBoy bearer key |
| Jobs to webhook receiver | Receiver identity and HTTPS endpoint are configured by an organization owner/admin | Minimal event body plus timestamped HMAC signature |
| PaperBoy/operator to DNS | Registrar, DNS provider, and change-control accounts are trusted | SPF and DKIM public records, domain verification |
| GitHub to hosted ARM64 CI runner | Same-repository contributors and workflow definitions are trusted to run code | Source, actions, service containers, short-lived runner token, Docker access |

Callers can control request bodies, IDs, headers, email addresses and content, template data and author-authored HTML, attachments, import/feedback payloads, webhook endpoint URLs, MCP arguments, and replay timing. Remote SMTP servers, webhook receivers, providers, and DNS can return attacker-influenced responses. Operators control deployment secrets, network policy, D1, private R2 storage, SMTP relay policy, Cloudflare configuration, DNS, source-control permissions, and the runner host.

The deployment assumptions are explicit:

- Production secrets come from a protected secret store, are independently generated, and are available only to the processes that need them. They are not placed in Git, images, command-line arguments, logs, or MCP configuration committed to the repository.
- Web, MCP, jobs, CI, and development mail processes default to `TZ=Australia/Sydney`. Each user can persist a different IANA timezone for console, log, and scheduling surfaces. Provider and database instants are normalized to UTC before persistence or protocol output.
- Cloudflare Queues carries bounded wake-up hints only; per-minute Cron reconciliation restores missed or long-delayed (>24h) work from D1. Queue messages must never contain message bodies, recipients, credentials, or attachment bytes.
- Production R2 attachment storage is private with no public bucket access or public object URLs; Workers access it solely through the `ATTACHMENTS` binding. Local development storage confines keys under a private root directory with restrictive permissions.
- D1, R2 attachment storage, backups, and observability stay in the approved region/jurisdiction with least-privilege access, encryption, recovery testing, and retention controls.
- SMTP submission requires authenticated TLS. Cloudflare Email Service uses the literal `api_token` username, an URL-encoded API token, implicit TLS on port 465, and a narrowly scoped token.
- Production egress policy limits SMTP, Cloudflare, AWS APIs, AWS SNS certificate/confirmation hosts, DNS, and webhook traffic. DNS resolution and connection targets are monitored to reduce private-network access and DNS-rebinding risk.
- Repository and branch protections restrict same-repository workflow changes. Self-hosted runners are disposable, isolated from production secrets and networks, and hold no durable credentials after a job.

## Attack Surface, Mitigations, and Attacker Stories

### Authentication, tenant isolation, and MCP

An attacker may steal a `pb_live_...` key and call REST or MCP tools. PaperBoy stores only the SHA-256 hash, parses a public key identifier before lookup, compares hashes in constant time, checks revocation and environment, and derives the organization from the authenticated principal. MCP tools do not accept an arbitrary organization ID and re-use domain services and role checks rather than forming a parallel privileged API.

The honest limit is that hashing protects the database copy, not an active bearer token. A leaked API key grants that key's organization/environment capabilities until it is revoked. A leaked local MCP environment also exposes every credential available to that child process. Operators must scope keys, avoid production keys in agent transcripts/configuration, monitor `lastUsedAt`, and revoke on suspicion. Broadcasts planned with a revoked key are held, but emails it has queued or scheduled, up to a year ahead, still go out, so that an app can change its key. After a theft, cancel them as well: the console's **API keys** page counts them next to the revoked key.

A forged navigation cookie may pass the lightweight route guard, but protected data access still requires the server-side Better Auth session. Account takeover, a leaked Better Auth secret, or a compromised source-control/operator account remains capable of crossing the intended boundary.

Auth requests are limited per client: three sign-in, sign-up, or password-change attempts in ten seconds. The client is identified by `CF-Connecting-IP`, which Cloudflare sets and callers cannot forge, and attempts are counted in D1 under a digest of the address so that every isolate shares one count. This slows guessing from one address; it does not stop an attacker with many addresses, so weak or reused passwords still need TOTP or a passkey.

Password sign-in can require TOTP or one single-use recovery code. Five failed challenges lock the account for 15 minutes, and a user may explicitly trust the challenge device for 30 days. TOTP secrets and recovery codes are encrypted by Better Auth under the application secret before storage. Passkeys use WebAuthn public-key credentials and are bound to the configured exact HTTPS origin and relying-party ID; private keys remain with the authenticator. Passkey sign-in is an independent passwordless factor and is not followed by TOTP. A compromised active session, trusted-device cookie, authenticator, recovery-code copy, application secret, or HTTPS origin remains an account-takeover boundary.

### DKIM, SMTP, Cloudflare Email Service, and Amazon SES

An attacker may try to extract or substitute a DKIM private key. PaperBoy generates 2048-bit RSA material, encrypts private keys with AES-256-GCM, uses a random IV, authenticates the ciphertext, and binds the envelope to the domain/key identifiers as additional authenticated data. The encryption key stays outside D1. Self-hosted signing rejects duplicate protected headers and signs a bounded header set.

If an attacker obtains both D1 contents and `PAPERBOY_DKIM_ENCRYPTION_KEY`, they can decrypt DKIM private keys. If a DKIM key, DNS account, SMTP credential, or Cloudflare API token leaks, the attacker may send mail, spoof the domain, consume provider quota, or damage reputation outside PaperBoy. Rotate the affected application and provider/DNS credentials, revoke old keys, and publish replacement DKIM records.

PaperBoy cannot prevent an open relay, sender spoofing, plaintext submission, or reputation damage when the operator configures the MTA incorrectly. The MTA must require authenticated TLS submission, restrict relay networks and sender domains, isolate bounce handling, and keep its own audit controls. `SMTP_TLS_MODE=opportunistic` and `disabled` are development/exception modes, not production defaults.

Provider settings persist only identifiers: one organization default, nullable domain overrides, and a message snapshot. Secrets stay in operator injection. Missing or malformed credentials fail before queue insertion, while an adapter that becomes unavailable after queueing fails the snapshotted message without downgrade or fallback. This prevents a provider-selection change from silently moving sensitive mail to another jurisdiction or trust boundary.

Cloudflare Email Service is a first-class live-provider boundary, not a special bypass. On Workers it delivers through the `EMAIL` `send_email` binding (structured payload) for configured sender domains, and outside Workers its SMTP credential is supplied through `CLOUDFLARE_EMAIL_SMTP_URL`, an organization-scoped equivalent, or a compatible Cloudflare-hosted `SMTP_URL`; the same queue/rate-limit/suppression path applies, and Cloudflare remains responsible for provider-owned DKIM, ARC, bounce, and suppression behavior. A successful PaperBoy submission is not proof of final delivery. Cloudflare can reject, suppress, delay, or reclassify a message after acceptance. Structured payloads omit `Date`, DKIM, and ARC headers so PaperBoy does not double-sign provider messages.

Amazon SES is also a first-class boundary. Credential fields are resolved from one complete organization scope or an operator default; PaperBoy never combines a partial tenant key with a global secret. IAM role assumption supports an optional external ID, while use of the workload credential chain requires an explicit opt-in. The role and source credentials still need least-privilege `ses:SendEmail`, `ses:SendBulkEmail`, `ses:GetAccount`, `ses:ListEmailIdentities`, and, when assumed, `sts:AssumeRole` policy. An AWS account, role trust policy, access key, verified identity, configuration set, or DNS compromise can bypass PaperBoy's intended controls and damage quota or reputation.

SES `SendEmail` receives bounded raw MIME and `SendBulkEmail` receives one common attachment/template shape with per-entry values and tags. Worker delivery stores the SES message ID; the bulk provider method returns its per-entry IDs. Neither path stores raw provider responses or AWS request IDs. A successful API response means SES accepted the request, not that the recipient server accepted the email. The console's sandbox/production and sending-enabled result is a regional account observation, not live-delivery proof.

SES quotas count recipients and are regional. Before each send, PaperBoy uses a D1 compare-and-set reservation guard shared by job invocations, refreshes `GetAccount` quotas, and limits itself to 80% of the observed per-second rate and 90% of the rolling 24-hour allowance. Quota waits and SES throttles do not consume a delivery attempt. The guard is deliberately conservative but cannot protect other applications using the same AWS account from collectively consuming the remaining SES quota; account-level monitoring and alarms remain required.

The signed SNS callback contains an organization UUID in its URL because SNS cannot present a PaperBoy bearer key. That UUID is not treated as authorization. PaperBoy requires an exact configured topic ARN, restricts certificate and confirmation URLs to the matching regional SNS host over HTTPS, refuses redirects, bounds downloads and request bodies, validates the X.509 signature, and only then parses the embedded SES event. Signature version 2 is recommended; version 1 remains accepted for AWS compatibility. EventBridge/REST/MCP ingestion instead requires a tenant-bound key whose creator remains an owner or admin.

SES events are correlated to exactly one message in the same organization and require the stored SES message ID to match. Provider event IDs are unique per organization/provider, so retries return the first event. Permanent-bounce and complaint addresses are normalized and must already belong to that message before suppression. Raw AWS payloads, recipients, diagnostics, SMTP responses, certificate bodies, and signatures are not persisted; only a payload hash, safe classifications, IDs, counts, and UTC instants remain. Provider timestamps outside the bounded acceptance window fall back to receipt time.

### Webhooks and outbound requests

An attacker may forge, replay, or alter a webhook. PaperBoy signs the exact raw body with HMAC-SHA256, includes an event ID and Unix timestamp, compares signatures in constant time, and documents a five-minute verification tolerance. The generated `whsec_...` value is returned only once; the database stores an AES-256-GCM envelope bound to the organization/endpoint context. Outbound event bodies exclude recipients, subjects, message bodies, attachments, credentials, and provider payloads. Inbound `email.received` includes `to`, `from`, and `subject` so a receiver can route a plus-address without receiving the body; the stored body is fetched over the authenticated receiving API.

Production endpoints require HTTPS, redirects are not followed automatically, requests time out, and retry behavior is bounded. HTTPS alone does not prevent a configured URL from resolving to a private/reserved address or rebinding between validation and connection. Until application-level address pinning exists, operators must enforce outbound DNS and network policy and treat webhook configuration as an egress/SSRF-capable privilege.

If `PAPERBOY_WEBHOOK_ENCRYPTION_KEY` and the database both leak, stored signing secrets can be decrypted. Rotate the master key and each receiver secret. Stable event IDs plus at-least-once delivery mean receivers must also deduplicate valid retries.

### Templates, messages, recipients, and attachments

Template authors control email HTML. PaperBoy supports only bounded dotted variable substitution, rejects helpers/expressions/prototype-sensitive keys, escapes HTML substitutions, and sandboxes the console preview without scripts, forms, same-origin credentials, navigation, or remote subresources. Recipients still receive author-controlled HTML in their mail client; safe template review and mail-client defenses remain necessary.

Attachment filenames never become paths. Bytes are written under generated keys with create-only semantics and a SHA-256 checksum, then size and integrity are checked before delivery. Local storage uses root-confined keys and restrictive permissions. R2 storage uses bounded private objects accessed solely through the Worker `ATTACHMENTS` binding without public URLs. Public status surfaces expose metadata only. Host or cloud administrators, compromised application processes or bindings, unsafe mounts, snapshots, and backups can still read attachment bytes.

Suppressions, per-organization limits, domain verification, API-key environment separation, and transactional queue insertion constrain abuse. They do not make outbound content trustworthy, stop every enumeration attempt, or replace provider/MTA abuse controls. A job-process crash after a provider accepts a message but before `sent` commits can produce a duplicate because delivery is at least once.

Subjects, names, and mail from strangers all reach console pages, which escape them. Should a script get into a page all the same, the page's Content-Security-Policy keeps it from running: scripts load only from PaperBoy, and one written into the page needs the code made for that one response. Pictures, styles, and fonts from elsewhere stay allowed, because the frames that preview emails inherit the policy.

### Private data in logs

PaperBoy's own log lines name what failed and leave out who it was about. The libraries under it are less careful: the database driver puts the values of a failed query in its error, and the sign-in and web libraries print such errors whole. A database fault could therefore have written a live session token or somebody's address to the Worker's logs, where more people can usually read them than can read the database. Everything the Worker logs or throws now has those values removed first, keeping the query, its cause, and where it happened. `bun run test:worker` breaks the database on purpose to check it.

### Open tracking and recipient privacy

Open tracking is off by default and requires an owner or admin to enable the persisted organization flag through the same console, REST, and MCP authorization rules. Queue creation snapshots the flag and adds a message-bound HMAC-SHA256 first-party URL only to HTML. The public route compares canonical signatures in constant time, returns the same transparent GIF for valid and invalid input, stores no recipient, IP address, user agent, or provider payload, and deduplicates to one `opened` event per message with a database uniqueness constraint.

The honest limit is that an open event proves only that the URL was fetched. Mail gateways, security scanners, image proxies, and prefetchers can create false positives; blocked images create false negatives. Product copy and MCP documentation state this explicitly. The dedicated `PAPERBOY_OPEN_TRACKING_SIGNING_KEY` stays outside D1 and must not be reused for unsubscribe, webhooks, or DKIM. Rotation invalidates outstanding pixels. SMTP and Cloudflare Email Service receive the same already-instrumented HTML, and neither provider gets a separate tracking bypass.

### Time and timezone integrity

An attacker or misconfigured host may try to exploit local-time differences around midnight, daylight-saving transitions, signature windows, or retry boundaries. PaperBoy stores instants as UTC epoch milliseconds in D1, emits RFC 3339 UTC through REST/MCP, uses fixed UTC instants for rate-limit/idempotency/retry logic, and translates calendar dates using each user's persisted validated IANA timezone (defaulting to `Australia/Sydney`). CI and local processes default to `TZ=Australia/Sydney`, and explicit timezone handling prevents host-local time drift.

User timezone preferences are strictly validated against the runtime's canonical IANA timezone list (never accepting abbreviations or raw offsets), and all authorization, rate-limit, idempotency, signature, and scheduling enforcement remains UTC-only. Operators must keep tzdata current, and external provider timestamps remain untrusted input until parsed, bounded, and normalized.

### Source control, dependencies, and CI

Gitleaks scans full Git history with its default rules plus explicit AWS access-key, PaperBoy API-key, webhook-secret, Base64 service-key, SMTP-credential, and Cloudflare Email SMTP-token patterns. The repository-pinned launcher downloads Gitleaks v8.30.1, verifies the release checksum manifest against a pinned SHA-256 digest, verifies the selected archive, and runs on the ephemeral GitHub-hosted runner. Source is not uploaded to a separate scanning SaaS. Private-key and environment files are ignored, but ignore rules are convenience controls rather than permission to store secrets in the worktree.

Secret detection can miss novel encodings, split secrets, low-entropy credentials, encrypted blobs, runtime leaks, or values introduced after the scan. It also cannot revoke a committed secret: remove the value from use, rotate it, investigate access, and then clean history under an approved incident procedure. A clean scan is evidence about known patterns, not proof that the repository contains no secrets.

Fork pull requests are skipped. Same-repository writers can still alter workflows and run code with the ephemeral runner's Docker access and short-lived token. Branch protection, code review, minimal GitHub permissions, no production secrets, and GitHub's post-job VM destruction are required. Third-party actions and downloaded binaries remain supply-chain boundaries even when versions and checksums are pinned.

### Secret handling response

For a suspected secret leak:

1. Revoke or rotate the API key, webhook secret, DKIM key, SMTP password, Cloudflare token, Better Auth secret, or encryption/signing key at its authority before treating source cleanup as containment. [Changing secrets](secrets.md) says what breaks, and how to avoid locking people out or breaking the opt-out links in sent mail.
2. Identify affected organizations, environments, provider submissions, runner jobs, logs, and MCP clients without copying the secret into tickets or chat.
3. Redeploy protected values, invalidate sessions/links where applicable, and verify old credentials fail.
4. Preserve scoped evidence and follow the operator incident process. Rewrite Git history only with explicit coordination because clones and caches retain old objects.

## Severity Calibration

### Critical

- Cross-tenant unauthenticated code execution or database compromise with broad plaintext access.
- Compromise of a signing/encryption authority that enables organization-wide spoofing at scale and has no effective containment short of emergency rotation.
- Self-hosted CI compromise that reaches production secrets or production infrastructure across tenants.

### High

- Cross-tenant read/write access to messages, recipients, attachments, domains, or secrets.
- Decryption or exfiltration of active DKIM/webhook material, SMTP credentials, or a Cloudflare Email token with demonstrated sending impact.
- Authentication or MCP authorization bypass that grants owner/admin capabilities or changes the authenticated tenant/environment.
- Practical webhook SSRF reaching sensitive private services or metadata endpoints.

### Medium

- Same-tenant privilege escalation, durable suppression/rate-limit bypass, or stored content execution requiring an authenticated lower-privilege member.
- Repeatable duplicate delivery, recipient/content disclosure, or timezone-boundary error with meaningful customer impact but no cross-tenant access.
- Secret-scanning bypass for a committed production credential without evidence it was used.

### Low

- Bounded metadata disclosure, confusing diagnostics, or hardening gaps requiring unlikely preconditions and exposing no secret/message content.
- Development-only insecure configuration that is explicitly rejected or safely defaulted in production.

Repository: target_sha256_dd02cf19c00d007aca419cc80c4a996aef94539bec9e6ee73d0cea8d61884915
Version: d4390fd5695dd3e956064c8933cc937845066874
