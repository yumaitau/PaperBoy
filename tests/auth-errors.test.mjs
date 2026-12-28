import assert from "node:assert/strict";
import test from "node:test";
import { authErrorMessage } from "../src/lib/auth-errors.ts";

test("a throttled attempt is not reported as wrong credentials", () => {
  const message = "Email or password is incorrect.";
  assert.match(authErrorMessage({ status: 429 }, message), /Too many attempts/);
  assert.equal(authErrorMessage({ status: 401 }, message), message);
  assert.equal(authErrorMessage({}, message), message);
});

test("a locked account is told how long to wait", () => {
  const error = { code: "ACCOUNT_TEMPORARILY_LOCKED", status: 429 };
  assert.match(authErrorMessage(error, "That code is invalid."), /locked for 15 minutes/);
});

test("somebody signed in for longer is told to sign in again, not that it went wrong", () => {
  const error = { code: "SESSION_NOT_FRESH", status: 403 };
  assert.match(authErrorMessage(error, "Passkey registration was cancelled."), /Sign out and in again/);
});
