import assert from "node:assert/strict";
import test from "node:test";
import { signUpPolicy } from "../src/lib/signup-policy.ts";

const policy = (value) => signUpPolicy({ PAPERBOY_PUBLIC_SIGNUP_ENABLED: value });

test("sign-up is closed unless it is opened on purpose", () => {
  assert.equal(signUpPolicy({}), "closed");
  assert.equal(policy(""), "closed");
  assert.equal(policy("false"), "closed");
  assert.equal(policy("true"), "open");
  assert.equal(policy("first"), "first");
});

test("sign-up rejects ambiguous configuration", () => {
  for (const value of ["TRUE", "First", "yes", " true"]) {
    assert.throws(() => policy(value), /must be true, false, or first/);
  }
});
