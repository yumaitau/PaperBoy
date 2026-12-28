# Move PaperBoy from AWS to Cloudflare

How to move a PaperBoy that runs on a server with Postgres, Redis, Amazon SES,
and S3 to Cloudflare Workers, D1, Queues, R2, and Email, without changing its
address or API. The parts were tested on a real move that took about nine
minutes of downtime.

The examples use `paperboy.example.com` for the console and API,
`mail.example.com` for a sender domain, and `<angle brackets>` for values of
your own. Keep the real ones, and your notes of the move, out of the repository.

| Concern | Before | After |
|---|---|---|
| Web and API | Your web host | Worker `paperboy` on a custom domain |
| Jobs | BullMQ and Redis | Queue `paperboy-jobs` and a per-minute cron |
| Database | Postgres | D1 `paperboy` |
| Attachments | S3 | R2 `paperboy-attachments` |
| Outbound mail | Amazon SES | Cloudflare Email Sending (`EMAIL` binding) |
| Inbound mail | SES receiving, S3, and a Lambda function | Email Routing to the Worker's `email` handler |

API keys are stored hashed and move as they are, so callers need no change.

## Deployment settings

The address, database, and sender domains come from the environment or from
`.env.deploy` in the checkout you build from. Git ignores that file.

```sh
PAPERBOY_PRODUCTION_URL=https://paperboy.example.com
PAPERBOY_PRODUCTION_D1_ID=<database id>
PAPERBOY_PRODUCTION_SENDER_DOMAINS=mail.example.com,news.example.com
# The same three with PAPERBOY_PREVIEW_ for `--mode preview`.
```

The host in the URL becomes the Worker's custom domain, unless it is on
`workers.dev`. The settings are fixed when you build. A build without them is for
testing only. Its Worker is called `paperboy-unconfigured` and its database does
not exist, so deploying it by mistake cannot replace your deployment.

## Phase 0: prepare, with no effect on production

1. Create the resources near your users: D1 `paperboy`
   (`--primary-location-hint`), R2 `paperboy-attachments` (`--location-hint`),
   and the queues `paperboy-jobs` and `paperboy-jobs-dlq`.
2. Apply the schema: `cf d1 migrations apply <database id> --dir migrations`.
3. Copy the production secrets into Worker secrets without printing them:
   `BETTER_AUTH_SECRET`, `PAPERBOY_DKIM_ENCRYPTION_KEY`,
   `PAPERBOY_WEBHOOK_ENCRYPTION_KEY`, `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY`,
   `PAPERBOY_OPEN_TRACKING_SIGNING_KEY`, and `PAPERBOY_SHARE_SIGNING_KEY`.
   They **must** keep the same values: they decrypt stored DKIM keys and webhook
   secrets, and validate existing sessions, unsubscribe links, and share links.
4. Onboard **every From domain in use** in Cloudflare Email Sending. Send a real
   message from each and check DKIM, SPF, and DMARC in what arrives. A domain
   with `p=reject; adkim=s` needs a DKIM signature by exactly that domain.
   A domain in another Cloudflare account has to be onboarded there, or keep its
   current provider.
5. Deploy the Worker on its `workers.dev` address first, so that nothing points
   at it yet.

## Phase 1: move, in a maintenance window

6. **Stop writes.** Stop the jobs process first, so that no queued mail is sent
   twice, then the web process. Callers get errors until step 11, so check
   afterwards that their retries went through.
7. **Export**, read-only, on the database host:
   `POSTGRES_CONTAINER=<container> sh scripts/pg-export-jsonl.sh`. Copy the
   archive back and compare its SHA-256.
8. **Convert and verify** locally:
   `bun scripts/pg-export-to-d1.ts <dir> out.sql --verify`. Counts must match and
   there must be no foreign key violations.
9. **Import:** `bun scripts/d1-import.ts <database id> out.sql`, then compare the
   counts with `_counts.txt`.
10. **Attachments:** download the current objects, then run
    `bun scripts/r2-upload-dir.ts paperboy-attachments <dir>`. It prints
    each file that failed, then the totals, which must say `failed 0`.
11. **Switch the address:** note the old DNS record for rollback and delete it.
    Set `PAPERBOY_PRODUCTION_URL` to the real address, build, and deploy; the
    Worker attaches the custom domain.
12. **Switch providers** only for organisations that used Amazon SES:
    `update orgs set outbound_provider = 'cloudflare-email' where outbound_provider = 'aws-ses'`.
    Leave unused workspaces alone. Inbound mail for a domain without a PaperBoy
    domain row needs exactly one organisation whose provider manages its senders;
    with two, such mail is ambiguous and is rejected.
13. **Switch inbound mail:** enable Email Routing on the receiving domain, which
    replaces its MX records. Add forwarding rules for any address people read,
    then a catch-all to the Worker `paperboy`. Note the old MX and SPF records.

## Phase 2: check at once

- Each caller's key gets a `200` from a read-only endpoint such as the domain
  list, and appears in the request log.
- One message from each From domain arrives with `dkim=pass` and `dmarc=pass`.
- Mail to the receiving domain appears in `GET /api/v1/received-emails` and its
  `email.received` webhook arrives. Forwarded addresses still forward.
- Signing in works with a password and with a passkey. Passkeys depend on the
  host name, so they survive only if it is unchanged.
- The Delivery page shows live jobs, and the dead-letter queue is empty.
- For a day, watch Worker errors, the queue backlog, bounces, and complaints.

## Go back

Until the old system is removed:

1. Remove the custom domain from the Worker and restore the old DNS record.
2. Disable Email Routing and restore the old MX and SPF records.
3. Start the old web and jobs processes.
4. Mail accepted since the move is only in D1. Export the rows created after it
   and send them through the API again, or accept the gap. Postgres is as it was
   at step 6.

## Phase 3: remove the old system

Wait until the new one has been stable for a week, and take a final database dump
and a copy of the attachments first. Then remove the old web and jobs processes,
the database and Redis if only PaperBoy used them, the SES receiving rules, their
Lambda functions and buckets, and the IAM policies they needed.

Other software may send through the same SES identities or share a role. Check
before you delete either.
