import vinext from "vinext/server/fetch-handler";
import { bindWorkerEnv } from "@/db";
import { runWithExecutionContext, type JobMessage } from "@/lib/job-queue";
import { keepLogsPrivate, privateError } from "@/lib/private-logs";
import { withContentSecurityPolicy, withSecurityHeaders } from "@/lib/security-headers";
import { runWithRequestUrl } from "@/lib/sign-in-path";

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

keepLogsPrivate();

function bind(env: Env): void {
  bindWorkerEnv(env);
  // Existing modules read configuration from process.env; mirror string bindings.
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") process.env[key] = value;
  }
}

export default {
  async fetch(received: Request, env: Env, ctx: ExecutionContext) {
    bind(env);
    const request = withContentSecurityPolicy(received);
    const response = await runWithExecutionContext(ctx, () =>
      runWithRequestUrl(request.url, () => vinext.fetch(request, env, ctx)),
    );
    return withSecurityHeaders(request, response);
  },

  async queue(batch: MessageBatch<JobMessage>, env: Env, ctx: ExecutionContext) {
    bind(env);
    await runWithExecutionContext(ctx, async () => {
      const { runJob } = await import("./jobs");
      for (const message of batch.messages) {
        try {
          await runJob(message.body);
          message.ack();
        } catch (error) {
          const kind =
            message.body && typeof message.body === "object" && "kind" in message.body
              ? String(message.body.kind)
              : "unknown";
          console.error(
            `PaperBoy ${kind} job failed; retrying.`,
            error instanceof Error ? error.name : "unknown error",
          );
          const attempts = Number.isFinite(message.attempts)
            ? Math.max(0, Math.min(10, Math.floor(message.attempts)))
            : 1;
          message.retry({ delaySeconds: Math.min(300, 2 ** attempts) });
        }
      }
    });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    bind(env);
    await runWithExecutionContext(ctx, async () => {
      const { reconcile } = await import("./jobs");
      await reconcile();
    }).catch((error: unknown) => {
      throw privateError(error);
    });
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    bind(env);
    await runWithExecutionContext(ctx, async () => {
      const { handleInboundEmail } = await import("./inbound-email");
      await handleInboundEmail(message);
    }).catch((error: unknown) => {
      throw privateError(error);
    });
  },
} satisfies ExportedHandler<Env, JobMessage>;
