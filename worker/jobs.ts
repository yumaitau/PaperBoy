import { databaseBytes, databaseNearlyFull } from "@/lib/database-size";
import { deleteExpiredAuthRateLimits, deleteExpiredSignIns } from "@/lib/auth-rate-limits";
import { processBroadcastJob } from "@/lib/broadcasts";
import { isCloudflareEmailEvent } from "@/lib/cloudflare-email-event-core";
import { ingestCloudflareEmailEvent } from "@/lib/cloudflare-email-events";
import {
  enqueuePendingMessage,
  enqueuePendingWebhook,
  flushJobDispatches,
  reconcilePendingJobs,
  type JobMessage,
} from "@/lib/job-queue";
import { touchJobHeartbeat } from "@/lib/job-heartbeat";
import { createEnvironmentOutboundRouter } from "@/lib/outbound-provider-runtime";
import { postgresAwsSesQuotaGuard } from "@/lib/postgres-aws-ses-quota-guard";
import { postgresWebhookStore as webhookStore } from "@/lib/postgres-webhook-store";
import { postgresWorkerStore as workerStore } from "@/lib/postgres-worker-store";
import { deleteExpiredRequestLogs } from "@/lib/request-logs";
import {
  clearExpiredEmailContent,
  deleteExpiredReceivedEmails,
  deleteExpiredWebhookRecords,
} from "@/lib/retention";
import { configuredWebhookEncryptionKey } from "@/lib/webhook-core";
import { processNextWebhook } from "@/lib/webhook-worker-core";
import { processNextMessage } from "@/lib/worker-core";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function workerId(kind: string): string {
  return `cf-${kind}-${crypto.randomUUID()}`.slice(0, 128);
}

/**
 * Run one queue message: a job of ours, or an event from a Cloudflare Email
 * Service subscription. Throwing makes the consumer retry it with backoff.
 */
export async function runJob(job: JobMessage): Promise<void> {
  if (!job || typeof job !== "object") return;
  try {
    if (isCloudflareEmailEvent(job)) {
      await ingestCloudflareEmailEvent(job);
      return;
    }
    switch (job.kind) {
      case "message": {
        if (!isUuid(job.messageId)) return;
        const adapter = createEnvironmentOutboundRouter({
          awsSesQuotaGuard: postgresAwsSesQuotaGuard,
          environment: process.env,
        });
        try {
          const result = await processNextMessage({
            adapter,
            deliveryModes: ["live", "test-sink"],
            messageId: job.messageId,
            store: workerStore,
            workerId: workerId("message"),
          });
          if (result.state === "retry") {
            await enqueuePendingMessage(result.messageId).catch(() => {
              console.error(
                `PaperBoy could not re-enqueue retry for message ${result.messageId}; the cron reconcile will retry it.`,
              );
            });
          }
          // "idle" means the row is not due yet or was claimed elsewhere; the
          // claim guard and the cron reconcile make re-dispatch unnecessary.
        } finally {
          adapter.close();
        }
        return;
      }
      case "broadcast":
        if (!isUuid(job.broadcastId) || !isUuid(job.orgId)) return;
        await processBroadcastJob({
          broadcastId: job.broadcastId,
          orgId: job.orgId,
        });
        return;
      case "webhook": {
        if (!isUuid(job.deliveryId)) return;
        if (!process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY) return;
        const result = await processNextWebhook({
          deliveryId: job.deliveryId,
          encryptionKey: configuredWebhookEncryptionKey(),
          store: webhookStore,
          workerId: workerId("webhook"),
        });
        if (result.state === "retry") {
          await enqueuePendingWebhook(result.deliveryId).catch(() => {
            console.error(
              `PaperBoy could not re-enqueue retry for webhook ${result.deliveryId}; the cron reconcile will retry it.`,
            );
          });
        }
        return;
      }
    }
  } finally {
    await flushJobDispatches();
  }
}

/** Tell whoever reads the logs that the database is filling up. */
async function warnWhenNearlyFull(): Promise<void> {
  const percent = databaseNearlyFull(await databaseBytes());
  if (percent === null) return;
  console.error(
    `PaperBoy's database is ${percent}% full, and every write fails once it is full. Set PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS to remove the bodies of old emails.`,
  );
}

/** Per-minute maintenance: re-dispatch due work and recover expired leases. */
export async function reconcile(): Promise<void> {
  try {
    await reconcilePendingJobs();
    await touchJobHeartbeat({ workerId: "cf-cron" });
    await deleteExpiredAuthRateLimits().catch(() => {
      console.error("PaperBoy could not delete expired auth rate limits.");
    });
    await deleteExpiredRequestLogs().catch(() => {
      console.error("PaperBoy could not delete expired request logs.");
    });
    await clearExpiredEmailContent().catch(() => {
      console.error("PaperBoy could not remove expired email content.");
    });
    await deleteExpiredReceivedEmails().catch(() => {
      console.error("PaperBoy could not delete expired received emails.");
    });
    await deleteExpiredWebhookRecords().catch(() => {
      console.error("PaperBoy could not delete expired webhook records.");
    });
    if (new Date().getUTCMinutes() === 0) {
      await deleteExpiredSignIns().catch(() => {
        console.error("PaperBoy could not delete expired sessions.");
      });
      await warnWhenNearlyFull().catch(() => undefined);
    }
  } finally {
    await flushJobDispatches();
  }
}
