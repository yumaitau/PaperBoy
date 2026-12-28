# When somebody cannot sign in

PaperBoy does not send password resets. Somebody who has a passkey can sign in with
that and carry on. Anybody else needs whoever runs the installation, and so may you.

> [!WARNING]
> Make sure that it is really them who asks, for example by calling them. An email
> saying "I am locked out" is what an attacker would send as well.

Run this in the repository, with the address that they sign in with:

```sh
bun scripts/let-back-in.mjs ann@example.com > back-in.sql
cf d1 query <database id> --sql "$(cat back-in.sql)"
rm back-in.sql
```

The first command prints a new password on the screen and connects to nothing. The
second should end with `Done`. It also signs them out everywhere and forgets their
trusted devices. Passkeys stay: if a device was stolen, have them remove its passkey
under **Settings**.

If they have lost their authenticator and its recovery codes too, add
`--without-authenticator` after the address. That turns it off, so have them set it up
again at once.

Tell them the password in person or by phone, and have them change it under
**Settings** straight away.
