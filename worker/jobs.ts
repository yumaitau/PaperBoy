import { processBroadcastJob } from "@/lib/broadcasts";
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
import { configuredWebhookEncryptionKey } from "@/lib/webhook-core";
import { processNextWebhook } from "@/lib/webhook-worker-core";
import { processNextMessage } from "@/lib/worker-core";

function workerId(kind: string): string {
  return `cf-${kind}-${crypto.randomUUID()}`.slice(0, 128);
}

/** Run one queue job. Throwing makes the consumer retry it with backoff. */
export async function runJob(job: JobMessage): Promise<void> {
  if (!job || typeof job !== "object") return;
  try {
    switch (job.kind) {
      case "message": {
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
            await enqueuePendingMessage(result.messageId);
          }
          // "idle" means the row is not due yet or was claimed elsewhere; the
          // claim guard and the cron reconcile make re-dispatch unnecessary.
        } finally {
          adapter.close();
        }
        return;
      }
      case "broadcast":
        await processBroadcastJob({
          broadcastId: job.broadcastId,
          orgId: job.orgId,
        });
        return;
      case "webhook": {
        if (!process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY) return;
        const result = await processNextWebhook({
          deliveryId: job.deliveryId,
          encryptionKey: configuredWebhookEncryptionKey(),
          store: webhookStore,
          workerId: workerId("webhook"),
        });
        if (result.state === "retry") {
          await enqueuePendingWebhook(result.deliveryId);
        }
        return;
      }
    }
  } finally {
    await flushJobDispatches();
  }
}

/** Per-minute maintenance: re-dispatch due work and recover expired leases. */
export async function reconcile(): Promise<void> {
  try {
    await reconcilePendingJobs();
    await touchJobHeartbeat({ workerId: "cf-cron" });
  } finally {
    await flushJobDispatches();
  }
}
