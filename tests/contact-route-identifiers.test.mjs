import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("../src/app/api/v1/contacts/[contactId]/route.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
);

test("contact routes preserve parameters already decoded by Next.js", async () => {
  const received = [];
  const handle = async (request, contactId) => {
    received.push({ method: request.method, contactId });
    return new Response(null, { status: 204 });
  };
  const modules = {
    "@/lib/api-key-request": { authenticateApiRequest: async () => null },
    "@/lib/request-logs": { withApiLog: (request, dependencies, run) => run(dependencies) },
    "@/lib/segment-http": {
      segmentApiServices: {},
      handleGetContactRequest: handle,
      handleUpdateContactRequest: handle,
      handleDeleteContactRequest: handle,
    },
  };
  const routes = {};
  new Function("require", "exports", outputText)((name) => {
    assert.ok(Object.hasOwn(modules, name), `Unexpected import ${name}`);
    return modules[name];
  }, routes);

  for (const method of ["GET", "PATCH", "DELETE"]) {
    for (const contactId of ["reader%2btag@example.net", "reader+tag@example.net", "reader%tag@example.net"]) {
      const response = await routes[method](
        new Request(`https://paperboy.test/api/v1/contacts/${encodeURIComponent(contactId)}`, { method }),
        { params: Promise.resolve({ contactId }) },
      );
      assert.equal(response.status, 204);
      assert.deepEqual(received.at(-1), { method, contactId });
    }
  }
});

test("nested contact and event identifier routes do not double-decode Next.js params", async () => {
  const cases = [
    {
      file: "../src/app/api/v1/contacts/[contactId]/segments/route.ts",
      handlers: ["handleListContactSegmentsRequest"],
      methods: ["GET"],
      module: "@/lib/segment-http",
      paramKey: "contactId",
      serviceExport: "segmentApiServices",
      values: ["reader%2btag@example.net", "reader%tag@example.net"],
    },
    {
      file: "../src/app/api/v1/contacts/[contactId]/topics/route.ts",
      handlers: ["handleListContactTopicsRequest", "handleUpdateContactTopicsRequest"],
      methods: ["GET", "PATCH"],
      module: "@/lib/segment-http",
      paramKey: "contactId",
      serviceExport: "segmentApiServices",
      values: ["reader%2btag@example.net", "reader%tag@example.net"],
    },
    {
      file: "../src/app/api/v1/contacts/[contactId]/segments/[segmentId]/route.ts",
      handlers: ["handleAddContactToSegmentRequest", "handleRemoveContactFromSegmentRequest"],
      methods: ["POST", "DELETE"],
      module: "@/lib/segment-http",
      paramKey: "contactId",
      serviceExport: "segmentApiServices",
      values: ["reader%2btag@example.net", "reader%tag@example.net"],
    },
    {
      file: "../src/app/api/v1/events/[identifier]/route.ts",
      handlers: ["handleGetEventRequest", "handleUpdateEventRequest", "handleDeleteEventRequest"],
      methods: ["GET", "PATCH", "DELETE"],
      module: "@/lib/custom-event-http",
      paramKey: "identifier",
      serviceExport: "customEventApiServices",
      values: ["user%2bsignup", "user%signup"],
    },
  ];

  for (const entry of cases) {
    const compiled = ts.transpileModule(
      readFileSync(new URL(entry.file, import.meta.url), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const seen = [];
    const handle = async (request, id) => {
      seen.push({ id, method: request.method });
      return new Response(null, { status: 204 });
    };
    const moduleExports = { [entry.serviceExport]: {} };
    for (const name of entry.handlers) moduleExports[name] = handle;
    const modules = {
      "@/lib/api-key-request": { authenticateApiRequest: async () => null },
      "@/lib/request-logs": { withApiLog: (request, dependencies, run) => run(dependencies) },
      [entry.module]: moduleExports,
    };
    const routes = {};
    new Function("require", "exports", compiled)((name) => {
      assert.ok(Object.hasOwn(modules, name), `Unexpected import ${name}`);
      return modules[name];
    }, routes);

    for (const method of entry.methods) {
      for (const value of entry.values) {
        const params =
          entry.paramKey === "contactId"
            ? { contactId: value, segmentId: "11111111-1111-4111-8111-111111111111" }
            : { identifier: value };
        const response = await routes[method](
          new Request(`https://paperboy.test/api/v1/test/${encodeURIComponent(value)}`, { method }),
          { params: Promise.resolve(params) },
        );
        assert.equal(response.status, 204);
        assert.deepEqual(seen.at(-1), { id: value, method });
      }
    }
  }
});
