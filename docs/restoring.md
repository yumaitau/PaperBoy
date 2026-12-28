# Restoring the database

How to take PaperBoy's database back to an earlier moment after a mistake, such
as a deleted organisation or a bad script. D1 can go back to any minute of the
last 30 days (7 on Cloudflare's free plan).

> [!WARNING]
> Do not only restore. The database would be as it was back then, with emails and
> broadcasts still waiting, and PaperBoy would **send them all again** within a
> minute. It would also have forgotten everybody who has opted out since.

These steps stop the sending first, and carry over what must not be lost. They
need the [`cf` CLI](https://developers.cloudflare.com/cf/), signed in to the
account that PaperBoy runs in. `cf d1 list` and `cf queues list` show the IDs.

1. **Stop sending.** PaperBoy still accepts mail, but what it accepts between the
   moment you go back to and the restore is lost if it has not been sent. Step 5
   lists it. Pause the apps that send, if you can.

   ```sh
   cf queues edit <queue id> --settings-delivery-paused
   ```

2. **Save what must survive**, giving the moment you want to go back to, with its
   time zone:

   ```sh
   bun scripts/restore.mjs before 2026-12-27T01:30:00Z > before.sql
   cf d1 query <database id> --sql "$(cat before.sql)" > saved.json
   bun scripts/restore.mjs after saved.json > after.json
   ```

   If the last command says that the file is not complete, go no further.

3. **Restore**, straight after that, because an opt-out that arrives in between is
   lost:

   ```sh
   cf d1 time-travel restore <database id> --timestamp 2026-12-27T01:30:00Z
   ```

   Keep the bookmark it prints for how the database was. Restoring to that
   bookmark undoes this step.

4. **If you have applied migrations since that moment**, apply them again:
   `cf d1 migrations apply <database id> --dir migrations`.

5. **Put back what you saved.** All of it is applied, or none.

   ```sh
   cf d1 query <database id> --batch @after.json
   ```

   This prints what you should look at; see below.

6. **Start sending again:**

   ```sh
   cf queues edit <queue id> --settings-delivery-paused=false
   ```

Then delete `before.sql`, `saved.json`, and `after.json`. They hold the addresses
of people who opted out.

If you restore to a moment before the first account and still have
`PAPERBOY_PRODUCTION_SIGNUP=first`, whoever signs up next owns the installation. Set
it to `false` and deploy before you restore.

## What to look at afterwards

| Printed | What it means |
|---|---|
| `emails not sent again` | They were waiting at that moment and have been dealt with since. They are under **Emails** as failed, with a note. Send one again only if you know that it never arrived. |
| `email lost` | PaperBoy accepted this email after that moment and had not sent it, so nobody gets it. Have the app send it again. |
| `broadcast lost` | It was created after that moment and had not finished. Create it again; if it had started, some people already have it. |
| `cancelled broadcast` | It was going out, or was sent, changed, or deleted later. To reach people it had missed, create another one. |
| `revoked API key` | It was revoked or deleted after that moment, so it stays revoked. The keys of an organisation that was gone altogether work again. |
| `member again` | This person had been removed since. Remove them again under **Organization** if they should not have access. |
| `webhook again` | This endpoint had been removed or switched off since. |

Everybody has to sign in again, since a session that had been signed out would
otherwise work once more. A password changed since that moment is the old one
again.

## What is lost

Everything PaperBoy did after that moment that the steps above do not name: the
record of emails sent, contacts added, templates changed, mail received. Emails
that had been sent have gone out all the same; the others are listed as `email
lost`. An app that repeats a request from after that
moment sends a second email, because its `Idempotency-Key` is forgotten.
Attachments are in a separate bucket, which a restore does not touch.
