# PaperBoy DNS operator guide

This guide covers SPF and DMARC for a PaperBoy sending domain. It uses `mail.example.com`, the documentation-only IPv4 address `203.0.113.10`, and the documentation-only IPv6 address `2001:db8::10`. Replace all three with your real sending domain and public outbound addresses.

The same guide is available to authenticated agents as the MCP resource `paperboy://docs/dns`.

## Choose the outbound transport first

PaperBoy hands on unsigned messages, either to your own mail server (MTA), which has to add the DKIM signature, or to a provider such as Cloudflare Email Sending, which adds its own. PaperBoy makes and rotates a DKIM key for each domain, but does not sign with it yet. Do not configure both paths as though they sign and send the same message.

For a self-hosted MTA, identify the public IP address that the recipient's mail server sees. Do not use a private LAN address. PaperBoy does not publish a shared SPF include domain; authorise the sending address directly with `ip4:` and, when used, `ip6:`.

## SPF for a self-hosted MTA

Set `PAPERBOY_SPF_RECORD` to the complete record before adding or checking the domain. Restart the PaperBoy process after changing its environment. PaperBoy then shows and verifies that exact value.

IPv4 only:

```dotenv
PAPERBOY_SPF_RECORD="v=spf1 ip4:203.0.113.10 ~all"
```

IPv4 and IPv6:

```dotenv
PAPERBOY_SPF_RECORD="v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 ~all"
```

The fallback value is `v=spf1 mx ~all`. Use it only when the domain's MX hosts really are the outbound senders. Direct `ip4:` and `ip6:` mechanisms are clearer for a box with fixed public addresses.

Publish the value from the PaperBoy domain screen or `paperboy_list_domains` as one TXT record at the sending domain:

| Type | Host | Value |
| --- | --- | --- |
| TXT | `mail.example.com` | `v=spf1 ip4:203.0.113.10 ~all` |

Use `@` only when the DNS provider uses it to mean the exact sending domain. Some providers expect the full hostname instead. Enter the value without surrounding quotation marks in dashboards that add them automatically.

A DNS owner name must not have two TXT records beginning with `v=spf1`; merge every legitimate sender into one record. `include`, `a`, `mx`, `exists`, and `redirect` can cause DNS lookups, and SPF permits at most 10 lookup-causing terms. The direct `ip4:` and `ip6:` mechanisms do not consume that lookup budget.

## Cloudflare Email Routing with a PaperBoy MTA

Cloudflare Email Routing is an inbound forwarding service. When Routing and PaperBoy use the same DNS owner name, merge Cloudflare's include with the PaperBoy sender IP in the one SPF record:

```dotenv
PAPERBOY_SPF_RECORD="v=spf1 ip4:203.0.113.10 include:_spf.mx.cloudflare.net ~all"
```

Publish:

| Type | Host | Value |
| --- | --- | --- |
| TXT | `mail.example.com` | `v=spf1 ip4:203.0.113.10 include:_spf.mx.cloudflare.net ~all` |

If Routing is on `example.com` and PaperBoy sends from `mail.example.com`, those are different owner names. Each can have its own single SPF record. Merge only when both services publish SPF at the same name.

Keep Cloudflare Routing's MX records and `cf2024-1._domainkey` DKIM record. Keep PaperBoy's separate `pb..._domainkey` record. If Cloudflare locks the Routing SPF record, unlock it from Email Routing settings before replacing it with the merged value; do not create a second SPF record.

## Cloudflare Email Sending

Cloudflare Email Sending is an outbound provider, not the same service as Email Routing. Cloudflare creates and manages SPF on `cf-bounce.<domain>`, DKIM on `cf-bounce._domainkey.<domain>`, and a DMARC record on `_dmarc.<domain>`. Use the exact records shown in Cloudflare's Email Sending settings.

Do not add the PaperBoy box IP to Cloudflare's `cf-bounce` SPF record, and do not replace Cloudflare's provider-managed DKIM selector with a PaperBoy selector. PaperBoy must hand this transport an unsigned, undated message so Cloudflare remains the signing authority.

If the same From domain also sends directly from your PaperBoy MTA, keep the direct sender policy at that domain and Cloudflare's separate policy at `cf-bounce.<domain>`. There is still only one SPF record at each owner name.

## Amazon SES Easy DKIM and MAIL FROM

Amazon SES identity and DNS state are regional. Verify the From domain in the same AWS region configured for the organisation. When SES owns signing, enable Easy DKIM and publish every CNAME name and value SES returns exactly. Do not invent selectors, copy values between regions, flatten the CNAMEs into TXT records, or replace them with PaperBoy's `pb...` selector.

PaperBoy's SES adapter submits unsigned raw MIME and SES applies Easy DKIM after acceptance. This build does not add a PaperBoy DKIM signature to the SES path. Keep PaperBoy's ownership and direct-MTA records when that separate route is used, but do not treat an unused PaperBoy selector as proof that the SES identity is ready.

SES uses an `amazonses.com` MAIL FROM domain by default. SPF can pass for that provider domain while DMARC aligns through Easy DKIM, so do not add `include:amazonses.com` to the visible From domain merely because SES sends the message.

For an optional custom MAIL FROM, choose a dedicated subdomain such as `bounce.mail.example.com` and publish the exact values SES shows for the selected region. The usual shapes are:

| Type | Host | Value |
| --- | --- | --- |
| MX | `bounce.mail.example.com` | `10 feedback-smtp.<region>.amazonses.com` |
| TXT | `bounce.mail.example.com` | `v=spf1 include:amazonses.com ~all` |

The custom MAIL FROM owner must remain separate from receiving or visible sending names. It still gets only one SPF record. For SPF-based DMARC, the custom MAIL FROM must align with the visible From domain; relaxed alignment permits a subdomain. Easy DKIM alignment remains the preferred baseline. Provider acceptance, PaperBoy DNS checks, and an SES production-access result are separate facts; prove all required layers before calling the route ready.

## Starter DMARC

Create `dmarc@mail.example.com`, or change the `rua` address below to a monitored mailbox that already exists. DMARC aggregate reports are XML attachments and may contain information about your sending sources.

Start in monitoring mode:

| Type | Host | Value |
| --- | --- | --- |
| TXT | `_dmarc.mail.example.com` | `v=DMARC1; p=none; rua=mailto:dmarc@mail.example.com` |

Keep `p=none` until reports show every legitimate sender passing aligned SPF or DKIM. PaperBoy's Verified status proves that its configured ownership, SPF, and active DKIM records resolve; it does not inspect DMARC reports or inventory other systems that send as your domain.

After correcting legitimate failures, replace the same TXT record with:

| Type | Host | Value |
| --- | --- | --- |
| TXT | `_dmarc.mail.example.com` | `v=DMARC1; p=quarantine; rua=mailto:dmarc@mail.example.com` |

Do not publish a second DMARC record. If Cloudflare Email Sending already manages `_dmarc.<domain>`, treat the value in its settings as authoritative and change policy through the supported Cloudflare workflow rather than adding another record.

## Publish and verify

1. Configure and restart PaperBoy with the complete `PAPERBOY_SPF_RECORD`.
2. Add the sending domain with the MCP tool `paperboy_create_domain`.
3. Publish the exact ownership, SPF, and pending DKIM TXT records PaperBoy returns.
4. Publish the starter DMARC record after confirming its reporting mailbox.
5. Query the public records from outside your private network:

```sh
dig +short TXT mail.example.com
dig +short TXT _dmarc.mail.example.com
dig +short TXT _paperboy.mail.example.com
dig +short TXT <selector>._domainkey.mail.example.com
```

6. Run `paperboy_verify_domain`. Live sending remains blocked until ownership, the exact configured SPF value, and an active PaperBoy DKIM selector match.

DNS caches may delay a new result. PaperBoy reports timestamps over MCP in UTC and displays console timestamps in each user's chosen IANA timezone; timezone policy does not change DNS values.

## References

- [IETF RFC 7208: Sender Policy Framework](https://datatracker.ietf.org/doc/html/rfc7208)
- [IETF RFC 7489: DMARC](https://datatracker.ietf.org/doc/html/rfc7489)
- [Cloudflare Email Service domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/)
- [Cloudflare Email authentication](https://developers.cloudflare.com/email-service/concepts/email-authentication/)
- [Amazon SES Easy DKIM](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html)
- [Amazon SES custom MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html)
- [Amazon SES DMARC alignment](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)

These records configure email authentication and handling policy. They do not establish legal or regulatory compliance.
