import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Exercise the actual handlers with React's event lifetime: currentTarget is
// cleared after dispatch, before an asynchronous auth request completes.
const source = ts.createSourceFile(
  "security-settings.tsx",
  readFileSync(new URL("../src/app/app/settings/security-settings.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function handler(name, bindings) {
  let declaration;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(declaration, `Missing ${name} handler`);
  const { outputText } = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  return new Function(...Object.keys(bindings), `${outputText}; return ${name};`)(...Object.values(bindings));
}

for (const name of ["changePassword", "addPasskey"]) {
  test(`${name} completes after React clears currentTarget`, async () => {
    let finish;
    const request = new Promise((resolve) => { finish = resolve; });
    let pending = false;
    let resets = 0;
    let status;
    let passkeys = [];
    const form = { reset() { resets += 1; } };
    const fields = new Map([
      ["currentPassword", "old-password"],
      ["newPassword", "new-password"],
      ["confirmPassword", "new-password"],
      ["name", "Work laptop"],
    ]);
    const submit = handler(name, {
      authClient: { changePassword: () => request, passkey: { addPasskey: () => request } },
      begin() {
        if (pending) return false;
        pending = true;
        return true;
      },
      finish() {
        pending = false;
      },
      mountedRef: { current: true },
      setError(message) { assert.fail(message); },
      setIsPending(value) { pending = value; },
      setStatus(value) { status = value; },
      setPasskeys(update) { passkeys = update(passkeys); },
      FormData: class {
        constructor(element) { assert.equal(element, form); }
        get(key) { return fields.get(key); }
      },
    });
    const event = { preventDefault() {}, currentTarget: form };
    const completed = submit(event);
    assert.equal(pending, true);
    // Re-entrant submission while in flight is ignored.
    await submit({ preventDefault() {}, currentTarget: form });
    event.currentTarget = null;
    const passkey = { id: "new-passkey", name: "Work laptop" };
    finish({ error: null, data: passkey });
    await completed;
    assert.equal(resets, 1);
    assert.equal(pending, false);
    assert.match(status, name === "changePassword" ? /Password changed/ : /Passkey added/);
    if (name === "addPasskey") assert.deepEqual(passkeys, [passkey]);
  });

  test(`${name} resets pending state and reports error when authClient rejects`, async () => {
    let pending = false;
    let errorMessage = null;
    const form = { reset() {} };
    const fields = new Map([
      ["currentPassword", "old-password"],
      ["newPassword", "new-password"],
      ["confirmPassword", "new-password"],
      ["name", "Work laptop"],
    ]);
    const submit = handler(name, {
      authClient: {
        changePassword: () => Promise.reject(new Error("offline")),
        passkey: { addPasskey: () => Promise.reject(new Error("NotAllowedError")) },
      },
      begin() {
        if (pending) return false;
        pending = true;
        return true;
      },
      finish() {
        pending = false;
      },
      mountedRef: { current: true },
      setError(message) {
        errorMessage = message;
      },
      setIsPending(value) {
        pending = value;
      },
      setStatus() {
        assert.fail("unexpected status");
      },
      setPasskeys() {
        assert.fail("unexpected passkeys update");
      },
      FormData: class {
        get(key) {
          return fields.get(key);
        }
      },
    });
    await submit({ preventDefault() {}, currentTarget: form });
    assert.equal(pending, false);
    assert.ok(errorMessage && errorMessage.length > 0);
  });
}

function handlerFromFile(relativePath, name, bindings) {
  const fileSource = ts.createSourceFile(
    relativePath,
    readFileSync(new URL(relativePath, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let declaration;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      declaration = node;
    }
    ts.forEachChild(node, visit);
  }
  visit(fileSource);
  assert.ok(declaration, `Missing ${name} handler in ${relativePath}`);
  const { outputText } = ts.transpileModule(declaration.getText(fileSource), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  return new Function(...Object.keys(bindings), `${outputText}; return ${name};`)(
    ...Object.values(bindings),
  );
}

test("AuthForm and TwoFactorForm reset pending state when authClient throws", async () => {
  for (const scenario of [
    {
      file: "../src/components/auth-form.tsx",
      name: "handleSubmit",
      invoke: (fn) => fn({ preventDefault() {}, currentTarget: {} }),
    },
    {
      file: "../src/components/auth-form.tsx",
      name: "handlePasskeySignIn",
      invoke: (fn) => fn(),
    },
    {
      file: "../src/components/two-factor-form.tsx",
      name: "handleSubmit",
      invoke: (fn) => fn({ preventDefault() {}, currentTarget: {} }),
    },
  ]) {
    let pending = false;
    let errorMessage = null;
    const pendingRef = { current: false };
    const mountedRef = { current: true };
    const fn = handlerFromFile(scenario.file, scenario.name, {
      authClient: {
        signIn: {
          email: () => Promise.reject(new Error("network down")),
          passkey: () => Promise.reject(new Error("WebAuthn cancelled")),
        },
        signUp: {
          email: () => Promise.reject(new Error("network down")),
        },
        twoFactor: {
          verifyTotp: () => Promise.reject(new Error("network down")),
          verifyBackupCode: () => Promise.reject(new Error("network down")),
        },
      },
      browserTimeZone: () => "UTC",
      callbackURL: "/app",
      method: "totp",
      mode: "sign-in",
      mountedRef,
      pendingRef,
      setError(message) {
        errorMessage = message;
      },
      setIsPending(value) {
        pending = value;
      },
      FormData: class {
        get(key) {
          return key === "code" ? "123456" : "user@example.com";
        }
      },
    });
    await scenario.invoke(fn);
    assert.equal(pending, false, `${scenario.file}:${scenario.name} stuck pending`);
    assert.equal(pendingRef.current, false);
    assert.ok(errorMessage && errorMessage.length > 0);
  }

  // Passkey errors must not echo raw backend error messages to unauthenticated users.
  let passkeyError = null;
  const passkeyPendingRef = { current: false };
  const passkeyFn = handlerFromFile("../src/components/auth-form.tsx", "handlePasskeySignIn", {
    authClient: {
      signIn: {
        passkey: async () => ({
          error: { message: "INTERNAL_SQLITE_DIAGNOSTIC_LEAK" },
        }),
      },
    },
    callbackURL: "/app",
    mountedRef: { current: true },
    pendingRef: passkeyPendingRef,
    setError(message) {
      passkeyError = message;
    },
    setIsPending() {},
  });
  await passkeyFn();
  assert.equal(
    passkeyError,
    "Passkey sign-in was cancelled or could not be verified.",
  );
});

test("AuthForm sign-up and TwoFactorForm ignore missing FormData fields instead of sending 'null'", async () => {
  const captured = [];
  const signUp = handlerFromFile("../src/components/auth-form.tsx", "handleSubmit", {
    authClient: {
      signIn: { email: () => Promise.resolve({ error: { message: "err" } }) },
      signUp: {
        email: (payload) => {
          captured.push(payload);
          return Promise.resolve({ error: { message: "err" } });
        },
      },
    },
    browserTimeZone: () => "UTC",
    callbackURL: "/app",
    mode: "sign-up",
    mountedRef: { current: true },
    pendingRef: { current: false },
    setError() {},
    setIsPending() {},
    FormData: class {
      get() {
        return null;
      }
    },
  });
  await signUp({ preventDefault() {}, currentTarget: {} });
  assert.equal(captured[0].name, "");
  assert.equal(captured[0].email, "");
  assert.equal(captured[0].password, "");

  const verify = handlerFromFile("../src/components/two-factor-form.tsx", "handleSubmit", {
    authClient: {
      twoFactor: {
        verifyTotp: (payload) => {
          captured.push(payload);
          return Promise.resolve({ error: { code: "INVALID" } });
        },
      },
    },
    callbackURL: "/app",
    method: "totp",
    mountedRef: { current: true },
    pendingRef: { current: false },
    setError() {},
    setIsPending() {},
    FormData: class {
      get() {
        return null;
      }
    },
  });
  await verify({ preventDefault() {}, currentTarget: {} });
  assert.equal(captured[1].code, "");
});

test("SecuritySettings changePassword and addPasskey do not echo raw backend error messages", async () => {
  for (const name of ["changePassword", "addPasskey"]) {
    let errorMessage = null;
    let pending = false;
    const fields = new Map([
      ["currentPassword", "old-password"],
      ["newPassword", "new-password"],
      ["confirmPassword", "new-password"],
      ["name", "Work laptop"],
    ]);
    const submit = handler(name, {
      authClient: {
        changePassword: () =>
          Promise.resolve({ error: { message: "INTERNAL_DB_LEAK: relation users" } }),
        passkey: {
          addPasskey: () =>
            Promise.resolve({ error: { message: "INTERNAL_WEBAUTHN_DETAIL" } }),
        },
      },
      begin() {
        if (pending) return false;
        pending = true;
        return true;
      },
      finish() {
        pending = false;
      },
      mountedRef: { current: true },
      setError(message) {
        errorMessage = message;
      },
      setIsPending(value) {
        pending = value;
      },
      setPasskeys() {
        assert.fail("unexpected passkeys update");
      },
      setStatus() {
        assert.fail("unexpected status");
      },
      FormData: class {
        get(key) {
          return fields.get(key);
        }
      },
    });
    await submit({ preventDefault() {}, currentTarget: { reset() {} } });
    assert.equal(pending, false);
    assert.ok(errorMessage && errorMessage.length > 0);
    assert.doesNotMatch(errorMessage, /INTERNAL_/);
  }
});

test("AuthForm safeAuthSwitchHref rejects external, javascript, and protocol-relative targets", () => {
  const safeAuthSwitchHref = handlerFromFile(
    "../src/components/auth-form.tsx",
    "safeAuthSwitchHref",
    {},
  );
  assert.equal(
    safeAuthSwitchHref("/invite/11111111-1111-4111-8111-111111111111?mode=sign-in", "/sign-in"),
    "/invite/11111111-1111-4111-8111-111111111111?mode=sign-in",
  );
  assert.equal(safeAuthSwitchHref("/sign-up", "/sign-in"), "/sign-up");
  assert.equal(safeAuthSwitchHref("https://evil.example/phish", "/sign-in"), "/sign-in");
  assert.equal(safeAuthSwitchHref("//evil.example/phish", "/sign-in"), "/sign-in");
  assert.equal(safeAuthSwitchHref("javascript:alert(1)", "/sign-in"), "/sign-in");
  assert.equal(safeAuthSwitchHref("/invite/abc\\evil", "/sign-in"), "/sign-in");
  assert.equal(safeAuthSwitchHref("/other-page", "/sign-in"), "/sign-in");
});
