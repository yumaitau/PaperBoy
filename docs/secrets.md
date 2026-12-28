# Secrets, and how to change them

PaperBoy's own secrets are Worker secrets. **Keep a copy of them somewhere safe,
such as a password manager.** Cloudflare never shows one again, and most cannot
be replaced without something breaking.

Make a new key with `openssl rand -base64 32`. Give every setting its own.

| Secret | If you just replace it |
|---|---|
| `BETTER_AUTH_SECRET` | Everybody is signed out. Whoever uses an authenticator app **can no longer sign in at all**, not even with a recovery code. |
| `PAPERBOY_UNSUBSCRIBE_SIGNING_KEY` | The unsubscribe links in every email you have sent stop working. |
| `PAPERBOY_OPEN_TRACKING_SIGNING_KEY` | Tracked links in every email you have sent lead nowhere, and opens are no longer counted. |
| `PAPERBOY_WEBHOOK_ENCRYPTION_KEY` | No webhook is delivered. PaperBoy cannot read the signing secrets it has stored. |
| `PAPERBOY_SHARE_SIGNING_KEY` | Shared emails and attachment links stop working. They last 48 hours at most, so create them again. |
| `PAPERBOY_DKIM_ENCRYPTION_KEY` | PaperBoy cannot read the DKIM keys it has stored. No way of sending uses them yet. |

If you did any of this by accident, put the old value back and everything works
again. Failed webhooks can be sent again on the **Webhooks** page.

## Keys for links in sent mail

`PAPERBOY_UNSUBSCRIBE_SIGNING_KEY` and `PAPERBOY_OPEN_TRACKING_SIGNING_KEY` take
up to five keys, separated by commas. The first signs new mail. The others are
only accepted, so links in mail that has already gone out go on working:

```dotenv
PAPERBOY_UNSUBSCRIBE_SIGNING_KEY=<new key>,<old key>
```

Leave the old key there for as long as somebody may open that mail. People have a
right to opt out, so keep old unsubscribe keys for good.

**If a key has leaked,** weigh what it allows:

- With an unsubscribe key, somebody can read the address in an unsubscribe link
  they have, and opt out an address if they know its internal IDs. Add a new key
  and keep the old one.
- With the tracking key, somebody can make links that start with your address and
  lead anywhere, which is useful for phishing. Leave the old key out, and accept
  that tracked links in old mail stop working.

## The sign-in secret

Keep `BETTER_AUTH_SECRET` as it is, and add the new one next to it with a number:

```dotenv
BETTER_AUTH_SECRET=<old secret>
BETTER_AUTH_SECRETS=1:<new secret>
```

Everybody signs in again, and authenticator apps and recovery codes go on
working. The old secret has to stay, as it still protects the codes of people who
set them up before. For the next change, put the newest first:
`BETTER_AUTH_SECRETS=2:<newest>,1:<new>`.

## The webhook key

There is no way to keep both. Set the new key, then open **Webhooks** and choose
**Replace signing secret** for each endpoint. Its receiver needs the new one. That
is also what to do if both the key and the database have leaked, or if only one
signing secret has.
