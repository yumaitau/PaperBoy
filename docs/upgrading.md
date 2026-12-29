# Upgrading

What to do, and what your users and API clients will notice, when you move a
running PaperBoy to a newer version. Newest first.

## December 2026

> [!IMPORTANT]
> Earlier versions can send the same mail twice in three ways, all fixed here.
> Until you have upgraded, do not edit a broadcast that has begun to send, click
> "Send" on one more than once, or repeat a broadcast request that lost its
> connection.
>
> This version also has fixes for published security flaws in the libraries that
> read incoming mail. If you receive mail with PaperBoy, upgrade soon.

### Before you deploy

These steps are for a PaperBoy that runs on Cloudflare Workers already. If yours
still runs on Postgres, [move it](cloudflare-cutover.md) instead: here you would
put an empty one in its place.

1. **Deployment settings moved.** `cloudflare.config.ts` no longer holds your
   address, database, or sender domains. Copy all three from your present file
   before you update it, into the environment or `.env.deploy` (see
   [Deployment](../README.md#deployment)). A build without them makes a Worker
   called `paperboy-unconfigured`, so it cannot replace yours by mistake. Then
   run `bun install --frozen-lockfile`: the security fixes are in the libraries.
2. **Apply migrations `0001` to `0004`:**
   `cf d1 migrations apply <database id> --dir migrations`. They replace some
   indexes, add one small table and one column, and change no data. The earlier version keeps working on the
   migrated database, so you can migrate first and go back if you need to. Mail and
   broadcasts that one version has begun, the other finishes. Opt-out links do not
   survive going back: the earlier version refuses those in mail that the newer one has
   sent, until you upgrade again. Upgrade again soon, or record such requests yourself.
   If you have done step 4, remove the subscription before you go back: the earlier
   version throws those bounces and complaints away. Webhook events that the newer
   version has tried more than five times end as failed when you go back; **Webhooks** can
   send them again.
3. **Build and deploy** as usual. No new secret is needed, and API keys,
   sessions, webhook secrets, and links in mail already sent all keep working. Then open
   `/api/health`: it says `migrations` if step 2 was left out, in which case received mail
   is put off until you do it.
4. **Optional: subscribe to Cloudflare's bounces and complaints.** Without it
   PaperBoy is never told that an address bounced. The
   [provider guide](outbound-providers.md) has the command.

5. **Decide who may send as your domains.** Everybody with an account has a
   workspace of their own, and all workspaces may use your sender domains and
   receive their mail, also those of people you have removed. This is not new. To
   limit it, set the Worker secret `PAPERBOY_OPERATOR_PROVIDER_ORGS` to the IDs of your own
   organisations. See the
   [provider guide](outbound-providers.md#who-may-use-the-operators-credentials).

`bun run jobs` is gone. The Worker's queue and cron had already replaced it.

Whoever has the console open should reload it after this upgrade: the first button they
press fails otherwise, with "Something went wrong". From this version on, an open page goes
on working through a deploy, and moves to the new version with the next thing they do.

### What API clients will notice

Most clients need no change. Of 28,560 generated requests sent to both the old
and the new version, only these kinds used to succeed and are now refused:

| Request | Before | Now |
|---|---|---|
| A field PaperBoy does not know, when creating or changing a webhook, event definition, or API key | Ignored | `422 validation_error` |
| Changing a contact property's `fallback_value` to the wrong type | Accepted | `422`, as when creating one |

Beyond that:

- **Broadcasts.** One that has reached anybody can no longer be edited (`409`).
  While it waits for the rate limit its status is `running`, not `scheduled`,
  and `hold_reason` says why one is stuck. `Idempotency-Key` used to be ignored
  and now prevents a second broadcast; batches of emails accept it too. A
  template that requires a variable no broadcast has, such as `first_name`, or that
  shows the whole `contact`, is refused (`422`); every recipient used to fail.
- **Waiting mail.** An email that waits for its schedule or a provider limit is
  checked against the suppression list again when it is due. If a recipient has
  been added since, it ends as `failed` with the code `recipient_suppressed`.
  Emails of a broadcast that is cancelled or deleted while they wait are cancelled
  too. A `completed` broadcast can be cancelled for as long as some of them wait.
- **Changing a planned broadcast's HTML** drops the text part written with it, and
  PaperBoy makes one from the new HTML. It used to keep saying the old thing.
- **`sent_at` of a broadcast's recipient** is when the provider accepted their email,
  as it is for the email itself. It used to be when the email was queued, also if it
  failed or still waits. `type=sent` lists the same recipients.
- **CSV files** may use semicolons or tabs, may have unnamed blank columns, and may
  end a row before its empty cells, as Excel does. Such files used to be refused.
- **Click tracking** also covers links written without quotes, as in minified HTML,
  and links that come after a stray quote mark.
- **`PUT /api/v1/webhooks`** and `paperboy_configure_webhook` answer `422
  several_webhooks` when an organisation has more than one. They used to change the
  address of the oldest. Change one by its ID instead.
- **Agent tools that delete** segments, topics, contact properties, organisation
  contacts, events, and automations now need `confirm: true`, as the others did.
- **Generated clients:** changing a template takes a `TemplateUpdateInput` and an
  audience's contact a `ContactUpdateInput`. No field in them is required. They used
  to demand a name and subject, or an address, that the API never needed. `reason` of
  a new suppression may be left out as well.
- **A key that expires** can create only keys that expire by the same time, and must
  say when: without `expires_at` it now gets `422`. A key lent for a day could make
  a permanent one.
- **Agents can read received mail**, with a key that has `messages.read`. See
  [what to watch for](inbound.md#agents) before you let one answer it.
- **Agents can attach 10 MiB** in all, as REST clients can. They were refused beyond
  about 3 MiB.
- **Checking a domain while DNS cannot be reached** no longer sets it back to
  `pending`, which stopped its mail. Only an answer that a record is missing does.
- **When Amazon SES cannot be asked** which domains may send, the API answers `503
  provider_connection_failed` with `Retry-After`. It used to answer `422`, which tells an app
  to give the email up.
- **A domain that two organisations have verified** receives for the one that did so
  last. Its mail used to bounce.
- **Invitations** work for 30 days after they were last sent. Older ones that nobody
  has accepted stop working when you upgrade; invite the person again.
- **The overview and its export** count live mail only. Mail sent with test keys used
  to be in the numbers.
- **Automations** take exactly one trigger step (`422` for more). The others never did
  anything. Those you have keep working.
- **`limit` above 100** for contacts or a broadcast's recipients gets `422`. It used
  to give 100, so a client that asked for 200 took the first page for the last.
- **Broadcasts use at most 80% of the send limit** in each minute, so a long one takes a
  quarter longer. The rest is kept for the emails that apps send meanwhile, which used to be
  refused with `429` until the next minute. Raise the limit if you want both to be faster.
- **Importing a list again** after deleting it no longer hides who opts out from broadcasts
  that were planned before. Marking the new contact was not enough; an unsubscribe link was.
- **Deleting somebody who opted out** also stops emails of a broadcast that still wait
  for them, for example until tomorrow because of the provider's daily limit.
- **Changing the address of an opted-out contact** keeps the old address opted out in
  the audiences that have it. They used to mail it again.
- **Test keys** can no longer change live broadcasts (`404`) or report bounces of
  live mail.
- **Received mail** has `reply_to`, where the sender wants answers. Contact forms and shops
  often send from an address that nobody reads. Mail received before the upgrade has none.
- **Received mail** that repeats a `Message-ID` with different content is stored,
  with `message_id` null. It used to be dropped.
- **Paging.** Contact and suppression lists refuse an `after` that is not the ID
  of an item (`422`). It used to be ignored.
- **Metrics.** An `end_date` includes that whole day, dates follow `timezone`,
  and `sent` leaves out mail that was cancelled or is still waiting. Figures for a
  broadcast leave out its test emails, and following an unsubscribe link is no
  longer a click. Expect the figures to move.
- **Contact imports.** A file without a name column keeps the names you have. An
  `unsubscribed` value that is not clearly yes or no refuses the file; it used to
  mean subscribed. An opt-out also counts for a contact you already have, which
  an import otherwise skips.
- **Deleting a contact by its address** returns the contact's ID, not the address.
- **Failures.** When a provider refuses your account rather than the email, such
  as after a password change, the email is retried instead of failing at once.
- **Speed.** Email used to wait up to five seconds in the queue, and most webhook events
  until the next minute. Both now leave at once. If apps on another continent send through
  PaperBoy, set `PAPERBOY_PRODUCTION_PLACEMENT` as well (see [Deployment](../README.md#deployment)).
- **Webhooks.** Events still waiting follow the endpoint to a new address. PaperBoy goes on
  trying for more than a day while a receiver is down. It used to give up after two and a
  half hours.

### What recipients and senders will notice

- Broadcasts leave out contacts marked unsubscribed at organisation level. They
  were mailed before, despite the mark, so a broadcast may go to fewer people.
- Broadcast mail has the one-click unsubscribe button that Gmail, Yahoo, and
  Outlook expect. It needs an `https://` `PAPERBOY_PUBLIC_URL`.
- Mail with only HTML also gets a plain-text part.
- Ordinary mail that used to bounce or vanish is now received: senders written
  `"Doe, Jane"`, blank subjects, photos without text, blind copies, and subjects
  that merely sounded like a bounce.

### What people using the console will notice

- `GET /api/health` tells an uptime monitor when the database, the cron or the queue has
  stopped, the provider takes no more mail today, or it cannot be reached or refuses the
  account, or a broadcast that is due does not go out. The sign-in page, which many watch,
  loads all the same.
- It also tells when received mail is put off, before the senders get it back.
- The Emails page says how many emails wait because of the provider's daily limit.
- New pages for received mail and webhooks, and "Send again" for a failed email.
- A planned broadcast says when people have joined or left its audience since, and can take
  the audience as it is now. It goes to those who were in it when it was planned, as before.
- A broadcast planned with an API key that has been revoked since or will have expired by
  then, or by somebody who has left, says so and can be taken over. It used to stop when it
  was due, for good.
- A broadcast says how many of its emails failed after it had passed them on, as in an outage
  of the provider, and can send those again. It used to say `completed` and nothing more.
- After you revoke an API key, you can cancel the emails that it still has scheduled, as you
  would after a theft. They go out otherwise, as before. Your webhooks get
  `email.cancelled` for each one.
- The template editor asks before a link throws away what you typed, says that saving a
  published template changes what goes out at once, and can duplicate one.
- Somebody who opted out and asks to come back can be subscribed again under **Lists**.
  Removing them from the suppression list never did that by itself.
- Unsubscribing and accepting an invitation work before the page has finished loading. On a
  slow connection a quick click was answered with "Forbidden", and nobody was unsubscribed.
- What somebody has typed is still there when their session ended before they sent it. They
  sign in, and the page says that it has to be sent again.
- When the connection fails while a form is being sent, "Try again" brings back what was
  typed. A broadcast that had been created all the same is not created a second time.
- After three sign-in attempts in ten seconds, a person is asked to wait.
- Removing a member also withdraws the invitations they sent that are still open.
- Pages run only the scripts that came with them, so one that a proxy adds, such
  as Cloudflare Web Analytics, does not run.
- Dashboard figures count each email once. With Amazon SES events connected,
  "Delivered" used to show double.

### New settings

All are off unless set. Make each a Worker secret, also those that are no secret: a
plain variable that you add in Cloudflare's dashboard is gone after the next deploy.

| Setting | Effect |
|---|---|
| `PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS` | Removes the bodies of old sent and cancelled emails. D1 stops accepting writes at 10 GB, and bodies are most of it. |
| `PAPERBOY_WEBHOOK_LOG_RETENTION_DAYS` | Deletes old records of webhook events that were accepted or failed for good. |
| `PAPERBOY_REQUEST_LOG_RETENTION_DAYS` | Deletes old API request logs. |
| `PAPERBOY_RECEIVED_EMAIL_RETENTION_DAYS` | Deletes old received emails and their attachments. |
| `PAPERBOY_OPERATOR_PROVIDER_ORGS` | Limits your sender domains and credentials to the organisations it lists. |

The two keys that sign links in mail, `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY` and
`PAPERBOY_OPEN_TRACKING_SIGNING_KEY`, now take older keys as well, so they can be
changed without breaking mail already sent. See [Secrets](secrets.md) before you
change any secret, and [Restoring the database](restoring.md) before you do that.
