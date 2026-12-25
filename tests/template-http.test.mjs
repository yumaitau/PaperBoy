import assert from "node:assert/strict";
import test from "node:test";
import { AuthorizationError } from "../src/lib/authorization.ts";
import { TemplateError } from "../src/lib/template-core.ts";
import {
  handleCreateTemplateRequest,
  handleDeleteTemplateRequest,
  handleDuplicateTemplateRequest,
  handleGetTemplateRequest,
  handleListTemplatesRequest,
  handlePreviewTemplateRequest,
  handlePublishTemplateRequest,
  handleUpdateTemplateRequest,
} from "../src/lib/template-http.ts";

const principal = {
  actorUserId: "user-one",
  apiKeyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  environment: "test",
  orgId: "11111111-1111-4111-8111-111111111111",
};
const fixedNow = new Date("2026-08-23T04:05:06.789Z");
const template = {
  createdAt: fixedNow,
  html: "<p>Hello {{reader.name}}</p>",
  id: "33333333-3333-4333-8333-333333333333",
  name: "Welcome",
  publishedAt: fixedNow,
  publishedVersion: 1,
  react: null,
  requiredVariables: ["reader.name"],
  status: "published",
  subject: "Welcome, {{reader.name}}",
  text: "Hello {{reader.name}}",
  updatedAt: fixedNow,
  version: 1,
};

function services(overrides = {}) {
  return {
    create: async () => template,
    delete: async () => undefined,
    duplicate: async () => template,
    get: async () => template,
    list: async () => [template],
    preview: async () => ({
      html: "<p>Hello </p>",
      missingVariables: ["reader.name"],
      subject: "Welcome, ",
      text: "Hello ",
    }),
    publish: async () => template,
    update: async () => template,
    ...overrides,
  };
}

function dependencies(overrides = {}) {
  return {
    authenticate: async (request) =>
      request.headers.get("authorization") === "Bearer valid"
        ? principal
        : null,
    services: services(),
    ...overrides,
  };
}

function request(method, body, authorization = "Bearer valid") {
  return new Request("https://paperboy.test/api/v1/templates", {
    body: body === undefined ? undefined : body,
    headers: {
      Authorization: authorization,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    method,
  });
}

test("template REST CRUD stays bound to the authenticated principal", async () => {
  const calls = [];
  const scoped = services({
    create: async (received, payload) => {
      calls.push(["create", received, payload]);
      return template;
    },
    delete: async (received, templateId) => {
      calls.push(["delete", received, templateId]);
    },
    get: async (received, templateId) => {
      calls.push(["get", received, templateId]);
      return template;
    },
    list: async (received) => {
      calls.push(["list", received]);
      return [template];
    },
    update: async (received, templateId, payload) => {
      calls.push(["update", received, templateId, payload]);
      return template;
    },
  });
  const deps = dependencies({ services: scoped });
  const createPayload = {
    name: "Welcome",
    subject: "Welcome, {{reader.name}}",
    text: "Hello {{reader.name}}",
  };
  const listResponse = await handleListTemplatesRequest(
    request("GET"),
    deps,
  );
  const createResponse = await handleCreateTemplateRequest(
    request("POST", JSON.stringify(createPayload)),
    deps,
  );
  const getResponse = await handleGetTemplateRequest(
    request("GET"),
    template.id,
    deps,
  );
  const updateResponse = await handleUpdateTemplateRequest(
    request("PATCH", JSON.stringify({ subject: "Updated" })),
    template.id,
    deps,
  );
  const deleteResponse = await handleDeleteTemplateRequest(
    request("DELETE"),
    template.id,
    deps,
  );

  assert.equal(listResponse.status, 200);
  assert.equal(createResponse.status, 201);
  assert.equal(getResponse.status, 200);
  assert.equal(updateResponse.status, 200);
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual((await listResponse.json()).data[0], {
    created_at: fixedNow.toISOString(),
    html: template.html,
    id: template.id,
    name: template.name,
    published_at: fixedNow.toISOString(),
    published_version: 1,
    react: null,
    required_variables: template.requiredVariables,
    status: "published",
    subject: template.subject,
    text: template.text,
    updated_at: fixedNow.toISOString(),
    version: 1,
  });
  assert.deepEqual(await deleteResponse.json(), {
    deleted: true,
    id: template.id,
  });
  assert.deepEqual(calls, [
    ["list", principal],
    ["create", principal, createPayload],
    ["get", principal, template.id],
    ["update", principal, template.id, { subject: "Updated" }],
    ["delete", principal, template.id],
  ]);
});

test("publish and duplicate stay bound to the authenticated principal", async () => {
  const calls = [];
  const deps = dependencies({
    services: services({
      duplicate: async (received, templateId) => {
        calls.push(["duplicate", received, templateId]);
        return template;
      },
      publish: async (received, templateId) => {
        calls.push(["publish", received, templateId]);
        return template;
      },
    }),
  });
  const publishResponse = await handlePublishTemplateRequest(
    request("POST"),
    template.id,
    deps,
  );
  const duplicateResponse = await handleDuplicateTemplateRequest(
    request("POST"),
    template.id,
    deps,
  );

  assert.equal(publishResponse.status, 200);
  assert.equal(duplicateResponse.status, 201);
  assert.equal((await publishResponse.json()).status, "published");
  assert.equal((await duplicateResponse.json()).id, template.id);
  assert.deepEqual(calls, [
    ["publish", principal, template.id],
    ["duplicate", principal, template.id],
  ]);
});

test("preview returns rendered content and missing variables without mutation", async () => {
  const calls = [];
  const deps = dependencies({
    services: services({
      preview: async (received, templateId, data) => {
        calls.push({ data, received, templateId });
        return {
          html: "<p>Hello </p>",
          missingVariables: ["reader.name"],
          subject: "Welcome, ",
          text: "Hello ",
        };
      },
    }),
  });
  const response = await handlePreviewTemplateRequest(
    request("POST", JSON.stringify({ data: { publication: "Daily" } })),
    template.id,
    deps,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    html: "<p>Hello </p>",
    missing_variables: ["reader.name"],
    subject: "Welcome, ",
    template_id: template.id,
    text: "Hello ",
  });
  assert.deepEqual(calls, [
    {
      data: { publication: "Daily" },
      received: principal,
      templateId: template.id,
    },
  ]);
});

test("preview rejects unsupported envelope fields", async () => {
  let called = false;
  const response = await handlePreviewTemplateRequest(
    request("POST", JSON.stringify({ data: {}, send: true })),
    template.id,
    dependencies({
      services: services({
        preview: async () => {
          called = true;
          return {};
        },
      }),
    }),
  );
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.equal(body.error.code, "validation_error");
  assert.equal(body.error.fields[0].field, "send");
  assert.equal(called, false);
});

test("unknown templates return 404 without leaking another tenant", async () => {
  const deps = dependencies({
    services: services({
      get: async () => {
        throw new TemplateError("TEMPLATE_NOT_FOUND");
      },
    }),
  });
  const response = await handleGetTemplateRequest(
    request("GET"),
    "22222222-2222-4222-8222-222222222222",
    deps,
  );
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.equal(body.error.code, "template_not_found");
  assert.equal(JSON.stringify(body).includes(principal.orgId), false);
});

test("invalid JSON, missing membership, and insufficient role are explicit", async () => {
  const invalidJson = await handleCreateTemplateRequest(
    request("POST", "{bad-json"),
    dependencies(),
  );
  const noMembership = await handleListTemplatesRequest(
    request("GET"),
    dependencies({
      services: services({
        list: async () => {
          throw new TemplateError("MEMBERSHIP_REQUIRED");
        },
      }),
    }),
  );
  const forbidden = await handleCreateTemplateRequest(
    request("POST", "{}"),
    dependencies({
      services: services({
        create: async () => {
          throw new AuthorizationError("templates.create");
        },
      }),
    }),
  );

  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error.code, "invalid_json");
  assert.equal(noMembership.status, 403);
  assert.equal((await noMembership.json()).error.code, "membership_required");
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "forbidden");
});

test("invalid bearer keys fail before template services run", async () => {
  let called = false;
  const response = await handleListTemplatesRequest(
    request("GET", undefined, "Bearer invalid"),
    dependencies({
      services: services({
        list: async () => {
          called = true;
          return [];
        },
      }),
    }),
  );

  assert.equal(response.status, 401);
  assert.match(response.headers.get("WWW-Authenticate"), /Bearer/);
  assert.equal(called, false);
});

test("scoped keys without matching template permissions fail with 403 before body validation", async () => {
  const scopedDeps = dependencies({
    authenticate: async () => ({
      ...principal,
      scopes: ["messages.read"],
    }),
  });
  const previewForbidden = await handlePreviewTemplateRequest(
    request("POST", JSON.stringify({ unsupported: true })),
    template.id,
    scopedDeps,
  );
  const createForbidden = await handleCreateTemplateRequest(
    request("POST", "{not-json"),
    scopedDeps,
  );
  const updateForbidden = await handleUpdateTemplateRequest(
    request("PATCH", "{not-json"),
    template.id,
    scopedDeps,
  );

  assert.equal(previewForbidden.status, 403);
  assert.equal((await previewForbidden.json()).error.code, "forbidden");
  assert.equal(createForbidden.status, 403);
  assert.equal((await createForbidden.json()).error.code, "forbidden");
  assert.equal(updateForbidden.status, 403);
  assert.equal((await updateForbidden.json()).error.code, "forbidden");
});

test("preview rejects >1 MiB payloads with 413 while template creation still accepts >1 MiB bodies", async () => {
  let previewCalled = false;
  let createCalled = false;
  const deps = dependencies({
    services: services({
      create: async () => {
        createCalled = true;
        return template;
      },
      preview: async () => {
        previewCalled = true;
        return {
          html: null,
          missingVariables: [],
          subject: "",
          text: null,
        };
      },
    }),
  });

  const oversizedPreview = await handlePreviewTemplateRequest(
    request("POST", JSON.stringify({ data: { blob: "x".repeat(1_100_000) } })),
    template.id,
    deps,
  );
  assert.equal(oversizedPreview.status, 413);
  assert.equal((await oversizedPreview.json()).error.code, "payload_too_large");
  assert.equal(previewCalled, false);

  const largeCreate = await handleCreateTemplateRequest(
    request(
      "POST",
      JSON.stringify({
        html: `<p>${"x".repeat(1_100_000)}</p>`,
        name: "Large Newsletter",
        subject: "Big Issue",
      }),
    ),
    deps,
  );
  assert.equal(largeCreate.status, 201);
  assert.equal(createCalled, true);
});
