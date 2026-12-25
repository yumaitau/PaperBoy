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
      begin() { pending = true; },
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
        pending = true;
      },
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
    assert.ok(errorMessage && errorMessage.length > 0);
  }
});
