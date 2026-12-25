import assert from "node:assert/strict";
import test from "node:test";
import { handleImportContactsRequest } from "../src/lib/audience-http.ts";
import { handleClickTrackingRedirectRequest } from "../src/lib/click-tracking-http.ts";
import { MAX_CONTACT_CSV_BYTES, SegmentError } from "../src/lib/segment-core.ts";
import { handleCreateContactImportRequest } from "../src/lib/segment-http.ts";
import { handleImportSuppressionsRequest } from "../src/lib/suppression-http.ts";

const principal = {
  actorUserId: "user-1",
  apiKeyId: "11111111-1111-4111-8111-111111111111",
  environment: "live",
  orgId: "22222222-2222-4222-8222-222222222222",
  scopes: null,
};

test("CSV imports accept uppercase Content-Type media types", async () => {
  let audienceCsv = "";
  const audienceResponse = await handleImportContactsRequest(
    new Request("https://paperboy.test/api/v1/audiences/33333333-3333-4333-8333-333333333333/contacts/import", {
      body: "email\nreader@example.net\n",
      headers: { "Content-Type": "TEXT/CSV; charset=utf-8" },
      method: "POST",
    }),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      services: {
        importContacts: async (_p, _id, csv) => {
          audienceCsv = csv;
          return {
            created: 1,
            importedAt: new Date("2026-10-01T00:00:00.000Z"),
            inputRows: 1,
            unchanged: 0,
            uniqueRows: 1,
            updated: 0,
          };
        },
      },
    },
  );
  assert.equal(audienceResponse.status, 200);
  assert.equal(audienceCsv, "email\nreader@example.net\n");

  let suppressionCsv = "";
  const suppressionResponse = await handleImportSuppressionsRequest(
    new Request("https://paperboy.test/api/v1/suppressions/import", {
      body: "email,reason\nreader@example.net,manual\n",
      headers: { "Content-Type": "Text/CSV; charset=UTF-8" },
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        import: async (_p, csv) => {
          suppressionCsv = csv;
          return {
            created: 1,
            importedAt: new Date("2026-10-01T00:00:00.000Z"),
            inputRows: 1,
            unchanged: 0,
            uniqueRows: 1,
            updated: 0,
          };
        },
      },
    },
  );
  assert.equal(suppressionResponse.status, 200);
  assert.equal(suppressionCsv, "email,reason\nreader@example.net,manual\n");
});

test("contact import endpoint maps oversized JSON and multipart uploads to 413 csv_too_large", async () => {
  const dependencies = {
    authenticate: async () => principal,
    services: {
      createContactImport: async () => {
        throw new SegmentError("CSV_TOO_LARGE");
      },
    },
  };

  const jsonResponse = await handleCreateContactImportRequest(
    new Request("https://paperboy.test/api/v1/contacts/imports", {
      body: JSON.stringify({ csv: "email\na@example.net\n" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    dependencies,
  );
  assert.equal(jsonResponse.status, 413);
  assert.equal((await jsonResponse.json()).error.code, "csv_too_large");

  const form = new FormData();
  form.set(
    "file",
    new File([new Uint8Array(MAX_CONTACT_CSV_BYTES + 1)], "huge.csv", {
      type: "text/csv",
    }),
  );
  let called = false;
  const multipartResponse = await handleCreateContactImportRequest(
    new Request("https://paperboy.test/api/v1/contacts/imports", {
      body: form,
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        createContactImport: async () => {
          called = true;
          throw new Error("should not reach service");
        },
      },
    },
  );
  assert.equal(multipartResponse.status, 413);
  assert.equal((await multipartResponse.json()).error.code, "csv_too_large");
  assert.equal(called, false);
});

test("click-tracking redirects set Cache-Control: no-store", async () => {
  const response = await handleClickTrackingRedirectRequest(
    {
      messageId: "11111111-1111-4111-8111-111111111111",
      signature: "sig",
      targetUrl: "https://example.com/article",
    },
    { record: async () => true },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://example.com/article");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
