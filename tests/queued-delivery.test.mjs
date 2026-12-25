import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("queued dispatch goes to the jobs queue instead of the web process", async () => {
  const [delivery, actions, jobs, queue] = await Promise.all([
    readFile(new URL("../src/lib/queued-delivery.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/logs/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../worker/jobs.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/job-queue.ts", import.meta.url), "utf8"),
  ]);

  assert.match(delivery, /enqueuePendingMessage/);
  assert.match(delivery, /dispatchQueuedOrganizationMessages/);
  assert.match(delivery, /isNull\(messages\.scheduledAt\)/);
  assert.match(delivery, /lte\(messages\.scheduledAt, now\)/);
  assert.doesNotMatch(delivery, /processNextMessage/);
  assert.doesNotMatch(delivery, /web-fallback/);
  assert.match(actions, /dispatchQueuedOrganizationMessages/);
  // The queue consumer retries via the queue; idle claims are left to the cron.
  assert.match(jobs, /result.state === "retry"/);
  assert.match(jobs, /enqueuePendingMessage\(result.messageId\)/);
  assert.match(jobs, /awsSesQuotaGuard:\s*postgresAwsSesQuotaGuard/);
  // Work beyond the Queues delay cap is dispatched by the per-minute reconcile.
  assert.match(queue, /MAX_QUEUE_DELAY_SECONDS/);
  assert.match(queue, /reconcilePendingJobs/);
});

test("rate-limited broadcasts stay on the jobs worker instead of pausing", async () => {
  const source = await readFile(
    new URL("../src/lib/broadcasts.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /deferRateLimitedBroadcast/);
  assert.match(source, /retryAfterSeconds: error.retryAfterSeconds/);
  assert.match(source, /status: "scheduled"/);
  assert.match(source, /requestBroadcastJob/);
  assert.doesNotMatch(source, /pauseRateLimitedRecipient/);
});
