import assert from "node:assert/strict";
import test from "node:test";
import { runWithRequestUrl, signInPath } from "../src/lib/sign-in-path.ts";

const from = (path) => runWithRequestUrl(`https://paperboy.example.com${path}`, signInPath);

test("a signed-out visitor is returned to the page they opened", () => {
  assert.equal(from("/app/logs"), "/sign-in?callbackURL=%2Fapp%2Flogs");
  assert.equal(
    from("/app/logs?status=sent&q=a%26b&_rsc=1x2y"),
    `/sign-in?callbackURL=${encodeURIComponent("/app/logs?status=sent&q=a%26b")}`,
  );
  assert.equal(from("/app?range=30"), "/sign-in?callbackURL=%2Fapp%3Frange%3D30");
});

test("sign-in stays plain when there is no page to return to", () => {
  assert.equal(signInPath(), "/sign-in");
  for (const path of ["/app", "/app?_rsc=1", "/", "//evil.example/app", "/api/v1/emails"]) {
    assert.equal(from(path), "/sign-in", path);
  }
  assert.equal(from("/app/overview/export?range=7"), "/sign-in");
  assert.equal(from("/app/logs/1/mime"), "/sign-in");
});
