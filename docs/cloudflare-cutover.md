# PaperBoy cutover: AWS (EC2 + Postgres + Redis + SES + S3) to Cloudflare (Workers + D1 + Queues + R2 + Email)

Goal: move `https://paperboy.yumait.au` to the `paperboy` Worker without
changing the API contract, then retire PaperBoy's AWS dependencies **only after
verification and Justin's approval**.

## Cutover log (2026-12-08, completed)

| Time (UTC) | Step |
|---|---|
| 09:4x | 14 sender domains onboarded in Cloudflare Email Sending; real probe from each: DKIM pass (d=own domain) + DMARC pass |
| 09:5x | Production D1 `26e6f808-e04c-4a1f-b731-9240d30a9d89` (OC), R2 `paperboy-attachments`, queues `paperboy-jobs(-dlq)`; schema applied; Worker deployed without domain |
| 10:01:32 | Coolify PaperBoy web + jobs containers stopped (`docker stop`; not deleted). 0 queued/sending rows, 0 DB connections |
| 10:02 | Final read-only export (sha256 d0b7bd4e…), converted + verified locally, imported to D1 |
| 10:06 | 54 attachments copied S3 -> R2 (MD5 verified) |
| 10:09 | Tunnel CNAME `paperboy.yumait.au` deleted; Worker custom domain attached. Downtime ~9 min |
| 10:10 | First live API send (yuma-factory, from yumait.au) -> Cloudflare Email -> sent |
| 10:12 | snagspot.app: SES MX replaced by Email Routing; apex SPF `v=spf1 -all` -> `v=spf1 include:_spf.mx.cloudflare.net ~all`; `hello@` forward rule; catch-all -> Worker `paperboy` |
| 10:19 | RangerOS, ScopeStack, WildTrack360 confirmed authenticating from their own hosts |
| 10:3x | Inbound to snagspot.app stored in D1; email.received webhook delivered to app.snagspot.app (204) |
| 12-08 22:3x | `scopestack.yumait.au` onboarded (15th sender): probe DKIM pass (d=scopestack.yumait.au) + DMARC pass; live API send `sent`. ScopeStack yarn Worker `scopestack-yarndigi` `PAPERBOY_FROM_EMAIL` changed from `@scopestack.yarndigi.com.au` (Yarndigi account, cannot be signed from Yuma) to `ScopeStack <no-reply@scopestack.yumait.au>` |

## AWS teardown (2026-12-08 ~23:20 UTC, approved by Justin; 7-day watch waived)

PR #139 merged (829a611) and production redeployed from `main`; API, live send
(`cloudflare-email`, sent), cron heartbeat and Worker errors (0) verified first.
Final `pg_dump -Fc` (sha256 754275d3…, 11,633 messages, pg_restore-verified)
plus both buckets' current objects are archived off-AWS on Justin's Mac
(`~/code-projects/archives/paperboy-aws/`).

Removed:
- EC2 `yumait-internal-apps`: containers paperboy-web, paperboy-jobs, Postgres
  `postgres-okly7…`, Redis `qtzirbw6…` (PaperBoy's own Redis); their volumes,
  network and images. kunthi (app/queue/scheduler, kunthi-pg, kunthi-redis
  `vicehiacc…`), blaksmith and blakwattle untouched and healthy.
- SES ap-northeast-1: receipt rule set `paperboy-inbound`, identity `snagspot.app`.
- Lambdas `paperboy-inbound-forwarder`, `snagspot-hello-forwarder`, their log
  groups and IAM roles.
- S3 `paperboy-inbound-…-ap-northeast-1` and `paperboy-attachments-…-ap-southeast-2`
  (all versions).
- IAM inline policies `PaperBoyAttachmentsS3`, `PaperBoyInboundS3`,
  `PaperBoySesVerifiedDomainSend` on `BlakSmithProductionEC2Role` (role kept).
- SSM parameter `/paperboy/bootstrap/...`.

Kept: SES ap-southeast-2 identities. They are not PaperBoy-only: `yumaos-inbound`
(beta.autmin.net) is active there, and `YumaLaraApps` (AmazonSESFullAccess) and
`rangeros-bedrock-haiku-user` (`rangeros-ses-send`) can send through SES.
Coolify still lists the deleted PaperBoy resources in its UI; delete those
entries there (the containers are already gone, so nothing will restart).

Rollback to AWS is no longer possible; D1 is the system of record.

Fix found during cutover: only formerly-SES orgs move to `cloudflare-email`. The
empty "Josh Luongo's workspace" was reverted to `smtp`, because two
provider-managed orgs make unowned recipient domains ambiguous (rejected).

Rollback records: tunnel CNAME `paperboy.yumait.au -> f61d8354-6c1c-421a-90c6-01f87c558767.cfargotunnel.com` (proxied);
snagspot.app `MX 10 inbound-smtp.ap-northeast-1.amazonaws.com`; snagspot.app SPF `"v=spf1 -all"`.

## Current state (audited 2026-12-08)

| Concern | Today | Target |
|---|---|---|
| Web + API | Coolify app `ug7uhkbf8x46myc9omsv70vu` on EC2 `yumait-internal-apps`, reached via the Cloudflare Tunnel CNAME `paperboy.yumait.au -> f61d8354-…cfargotunnel.com` (proxied) | Worker `paperboy`, custom domain `paperboy.yumait.au` |
| Jobs | Coolify app `spqzgt8p8m1idswilmb3if4i` (BullMQ) + Redis `vicehiacclabr1f4gkq5kexr` | Queue `paperboy-jobs` consumer + per-minute cron |
| Database | Postgres 17 container `postgres-okly7zliqycgdxrgrlhb2xba` (153 MB) | D1 `paperboy` (Oceania primary) |
| Attachments | S3 `paperboy-attachments-959038055523-ap-southeast-2` (54 current objects, 0.9 MB) | R2 `paperboy-attachments` |
| Outbound | SES ap-southeast-2 (instance role) | Cloudflare Email Sending (`EMAIL` binding) |
| Inbound | snagspot.app MX -> SES ap-northeast-1 -> S3 -> Lambda `paperboy-inbound-forwarder` -> `POST /api/v1/received-emails`; `hello@snagspot.app` -> Lambda `snagspot-hello-forwarder` | snagspot.app MX -> Email Routing: `hello@` forward rule; catch-all -> `paperboy` Worker `email` handler |

Callers using `PAPERBOY_URL=https://paperboy.yumait.au` and a `PAPERBOY_API_KEY`:
RangerOS, wildtrack360, alignr (both hosts), scopestack, kunthi, blakvault, blakwattle.
API keys are stored hashed and migrate verbatim, so callers need no change.

## Phase 0: prepare (no production impact)

1. Merge the port PR. `bun test` and `bunx tsc --noEmit` must be green.
2. Create the production resources: D1 `paperboy` (`--primary-location-hint oc`),
   R2 `paperboy-attachments` (`--location-hint oc`), queues `paperboy-jobs` and `paperboy-jobs-dlq`.
   Put the D1 id into `cloudflare.config.ts` (`ENVIRONMENTS.production.d1.id`).
3. Apply the schema: `cf-vault cf d1 migrations apply <prod-d1-id> --dir migrations`.
4. Copy the production secrets from the Coolify env (never print them) into
   Worker secrets for `paperboy`: `BETTER_AUTH_SECRET`, `PAPERBOY_DKIM_ENCRYPTION_KEY`,
   `PAPERBOY_WEBHOOK_ENCRYPTION_KEY`, `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY`,
   `PAPERBOY_OPEN_TRACKING_SIGNING_KEY`, `PAPERBOY_SHARE_SIGNING_KEY`.
   These **must** be the same values: they decrypt stored DKIM keys and webhook
   secrets, and validate existing sessions, unsubscribe links and share links.
5. Onboard every sending domain in Cloudflare Email Sending, and check DKIM, SPF
   and DMARC alignment with a real send to a mail-tester inbox from the preview Worker.
   Do this for **each From domain in use**: rangeros.com.au, yumait.au,
   complianceondemand.com.au, snagspot.app, autmin.net, beta.autmin.net,
   billing.yumait.com.au, yumait.com.au, plus the dormant identities
   (grick.au, indigi.link, wildtrack360.com.au, connect/upload.yumait.com.au,
   scopestack.yarndigi.com.au, banksia.yumait.au).
   - scopestack.yarndigi.com.au is in the **Yarndigi** Cloudflare account and must
     be onboarded there, or keep SES for it. Decide before cutover.
   - yumait.au has `p=reject; adkim=s; aspf=s`. DKIM must align strictly (d=yumait.au).
     Verify `dkim=pass header.d=yumait.au` and `dmarc=pass` before proceeding.
6. After import, switch only the orgs that used Amazon SES to `cloudflare-email`:
   `UPDATE orgs SET outbound_provider='cloudflare-email' WHERE outbound_provider='aws-ses'`.
   Leave other orgs alone: inbound routing for domains without a PaperBoy domain
   row needs exactly one provider-managed org, so converting an unused workspace
   too makes every such recipient ambiguous and it is rejected.
7. Deploy the Worker **without** the custom domain: `bun run build:vinext && cf-vault cf deploy`.

## Phase 1: cutover (maintenance window, about 15 minutes)

8. **Freeze writes on AWS.** In Coolify, stop the jobs app (`spqzgt8p8m1idswilmb3if4i`)
   so no queued mail is sent twice. Put the web app into maintenance: set its
   env `PAPERBOY_MAINTENANCE=1`, or stop it. Callers then get 5xx briefly. RangerOS
   retries sends, so check its outbox drains after cutover.
9. **Export:** `scripts/pg-export-jsonl.sh` via SSM (read-only), then copy the export
   back via SSM port-forward and verify the sha256.
10. **Convert + verify locally:** `bun scripts/pg-export-to-d1.ts <dir> out.sql --verify`
    (exact counts, no FK violations).
11. **Import:** `cf-vault bun scripts/d1-import.ts <prod-d1-id> out.sql`, then
    compare counts with `_counts.txt`.
12. **Attachments:** `aws s3 sync` the attachments bucket down (current versions), then
    `cf-vault bun scripts/r2-upload-dir.ts paperboy-attachments <dir>`. All must report OK.
13. **Switch HTTP:** delete the tunnel CNAME `paperboy.yumait.au` (record the
    tunnel id `f61d8354-6c1c-421a-90c6-01f87c558767` for rollback), then add
    `paperboy.yumait.au` to `ENVIRONMENTS.production.domains` and redeploy
    (`cf deploy` attaches the Worker custom domain).
14. **Switch inbound:** enable Email Routing on snagspot.app. Add the rule
    `hello@snagspot.app -> forward` to the current `FORWARD_TO` address (verify the
    destination first), plus a catch-all -> Worker `paperboy`. Email Routing
    replaces the MX record (`inbound-smtp.ap-northeast-1.amazonaws.com`).

## Phase 2: verify (immediately after)

- `GET https://paperboy.yumait.au/api/v1/...` with each caller's key returns 200 (use
  a read-only endpoint, e.g. list domains). Check request_logs for each key name:
  RangerOS production final, WildTrack360, Alignr, ScopeStack Yuma/Yarn, homelab
  (kunthi), blakvault, blakwattle, Snagspot, Autmin, Yuma Bill.
- Send one test email through the API from each active From domain. It should be
  `delivered`, with `dkim=pass` and `dmarc=pass` in the received headers.
- Send a mail to an address @snagspot.app: it appears in received emails and the
  `email.received` webhook fires to app.snagspot.app. Send to `hello@`: it is forwarded.
- Dashboard login (password + passkey; the RP id is unchanged).
- The cron heartbeat is live (logs page shows the worker live), and the DLQ is empty.
- Watch for 24 hours: Workers errors, the queue backlog, Email Sending bounces/complaints.

## Rollback (any time before AWS teardown)

1. Remove the custom domain from the Worker, and recreate the proxied CNAME
   `paperboy.yumait.au -> f61d8354-6c1c-421a-90c6-01f87c558767.cfargotunnel.com`.
2. Disable Email Routing on snagspot.app and restore
   `MX 10 inbound-smtp.ap-northeast-1.amazonaws.com`.
3. Restart the Coolify web and jobs apps.
4. Writes accepted on Cloudflare since cutover are in D1. Export the new rows with
   `cf d1 query` (messages, events, received_emails created after the cutover time)
   and replay them through the API, or accept the small gap. Postgres stays exactly
   as it was frozen at step 8.

## Phase 3: retire AWS (only after Justin approves, at least 7 days stable)

Do **not** touch kunthi, blaksmith or blakwattle on the same host.
- Coolify: delete the PaperBoy web and jobs apps, the Postgres `postgres-okly7…`, and Redis `vicehiacc…`
  (take a final pg_dump into the archive bucket first).
- SES ap-northeast-1: delete the receipt rule set `paperboy-inbound`, the Lambdas
  `paperboy-inbound-forwarder` and `snagspot-hello-forwarder`, and the bucket `paperboy-inbound-…`.
- S3 `paperboy-attachments-…`: the 9.7 GB is old object versions. Archive or delete.
- IAM: remove the inline policies `PaperBoyAttachmentsS3`, `PaperBoyInboundS3` and
  `PaperBoySesVerifiedDomainSend` from `BlakSmithProductionEC2Role`. Keep the role:
  blaksmith uses it.
- SES identities: delete them only once nothing else sends through SES.
  **autmin.net inbound still uses SES ap-southeast-2** (`autmin-inbound-…`), and
  other apps may send via SES directly. Audit before deleting.
