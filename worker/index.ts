import vinext from "vinext/server/fetch-handler";
import { bindWorkerEnv } from "@/db";
import type { JobMessage } from "@/lib/job-queue";

/**
 * PaperBoy Worker entry.
 *
 * fetch:     the Next.js app (pages, REST API, MCP) via vinext.
 * queue:     message delivery, broadcast processing and webhook delivery.
 * scheduled: per-minute reconcile of due work (BullMQ maintenance replacement).
 * email:     inbound mail from Email Routing (SES receiving replacement).
 */

type Env = Record<string, unknown> & {
  DB: D1Database;
  JOBS: Queue<JobMessage>;
  EMAIL?: SendEmail;
  ATTACHMENTS?: R2Bucket;
};

function bind(env: Env, ctx: ExecutionContext): void {
  bindWorkerEnv(env);
  (globalThis as { __PAPERBOY_CTX__?: ExecutionContext }).__PAPERBOY_CTX__ = ctx;
  // Existing modules read configuration from process.env; mirror string bindings.
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") process.env[key] = value;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    bind(env, ctx);
    return vinext.fetch(request, env, ctx);
  },

  async queue(batch: MessageBatch<JobMessage>, env: Env, ctx: ExecutionContext) {
    bind(env, ctx);
    const { runJob } = await import("./jobs");
    for (const message of batch.messages) {
      try {
        await runJob(message.body);
        message.ack();
      } catch (error) {
        console.error(
          `PaperBoy ${message.body.kind} job failed; retrying.`,
          error instanceof Error ? error.message : "unknown error",
        );
        message.retry({ delaySeconds: Math.min(300, 2 ** message.attempts) });
      }
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    bind(env, ctx);
    const { reconcile } = await import("./jobs");
    await reconcile();
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    bind(env, ctx);
    const { handleInboundEmail } = await import("./inbound-email");
    await handleInboundEmail(message);
  },
} satisfies ExportedHandler<Env, JobMessage>;
