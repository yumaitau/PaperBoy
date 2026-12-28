import assert from "node:assert/strict";
import test from "node:test";
import { simpleParser } from "mailparser";
import { cloudflareEmailBuilder } from "../src/lib/cloudflare-email-adapter.ts";
import { parseMailbox } from "../src/lib/email-core.ts";
import { asciiMailbox, buildSmtpMimeMessage } from "../src/lib/email-delivery.ts";

const address = "help@example.com";
const cases = [
  // [as given, name, header text]
  [address, null, address],
  [`<${address}>`, null, address],
  [`"" <${address}>`, null, address],
  [`Acme Help <${address}>`, "Acme Help", `Acme Help <${address}>`],
  [`"Acme Help" <${address}>`, "Acme Help", `Acme Help <${address}>`],
  [`Jane (Support) <${address}>`, "Jane (Support)", `"Jane (Support)" <${address}>`],
  [`"Doe, Jane" <${address}>`, "Doe, Jane", `"Doe, Jane" <${address}>`],
  [`"The \\"A\\" Team" <${address}>`, 'The "A" Team', `"The \\"A\\" Team" <${address}>`],
  [`Zoë <${address}>`, "Zoë", `=?UTF-8?B?${Buffer.from("Zoë").toString("base64")}?= <${address}>`],
];

function message(from, extra = {}) {
  return {
    attachments: [],
    from,
    html: null,
    subject: "Hello",
    text: "One\nTwo\r\nThree",
    to: ["reader@example.net"],
    ...extra,
  };
}

test("a mailbox splits into its name and address", () => {
  for (const [given, name, header] of cases) {
    assert.deepEqual(parseMailbox(given), { address, name }, given);
    assert.equal(asciiMailbox(given), header, given);
  }
  assert.equal(parseMailbox("not an address"), null);
});

test("a long name in another script stays ASCII and decodes back", async () => {
  const name = "日本語のとても長い差出人の名前です👩‍👩‍👧".repeat(3);
  const header = asciiMailbox(`${name} <${address}>`);
  assert.match(header, /^[\x20-\x7e]+$/);
  assert.ok(header.split(" ").every((word) => word.length <= 75));
  const parsed = await simpleParser(`From: ${header}\r\n\r\n`);
  assert.deepEqual(parsed.from.value, [{ address, name }]);
});

test("composed mail keeps the whole name and ends every line with CRLF", async () => {
  for (const [given, name] of cases) {
    const mime = await buildSmtpMimeMessage(
      message(given, { cc: [given], replyTo: [given], to: [given] }),
    );
    assert.doesNotMatch(mime.toString("latin1"), /(?<!\r)\n|\r(?!\n)/);
    const parsed = await simpleParser(mime);
    for (const field of ["from", "to", "cc", "replyTo"]) {
      assert.deepEqual(parsed[field].value, [{ address, name: name ?? "" }], `${field}: ${given}`);
    }
  }
});

test("the Cloudflare binding gets a name as an object, never inside the address", () => {
  const sent = cloudflareEmailBuilder(
    message(`Jane (Support) <${address}>`, {
      bcc: ["audit@example.org"],
      cc: [`"Doe, Sam" <sam@example.net>`],
      replyTo: [`Zoë <zoe@example.com>`],
      to: ["reader@example.net", "Ann <ann@example.net>"],
    }),
  );
  assert.deepEqual(
    { bcc: sent.bcc, cc: sent.cc, from: sent.from, replyTo: sent.replyTo, to: sent.to },
    {
      bcc: ["audit@example.org"],
      cc: [{ email: "sam@example.net", name: "Doe, Sam" }],
      from: { email: address, name: "Jane (Support)" },
      replyTo: { email: "zoe@example.com", name: "Zoë" },
      to: ["reader@example.net", { email: "ann@example.net", name: "Ann" }],
    },
  );
});
