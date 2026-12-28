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

function kindOf(job: JobMessage): string {
  return job && typeof job === "object" && "kind" in job ? String(job.kind) : "unknown";
}

/** Emails of broadcasts that one batch sends side by side. */
const BULK_AT_ONCE = 4;

/** Run one queue message, and have the queue try it again later if it fails. */
async function consume(message: Message<JobMessage>, ctx: ExecutionContext): Promise<void> {
  try {
    // Its own context, so that a job only waits for work that it has started.
    await runWithExecutionContext(ctx, async () => {
      const { runJob } = await import("./jobs");
      await runJob(message.body);
    });
    message.ack();
  } catch (error) {
    console.error(
      `PaperBoy ${kindOf(message.body)} job failed; retrying.`,
      error instanceof Error ? error.name : "unknown error",
    );
    const attempts = Number.isFinite(message.attempts)
      ? Math.max(0, Math.min(10, Math.floor(message.attempts)))
      : 1;
    message.retry({ delaySeconds: Math.min(300, 2 ** attempts) });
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
    // A webhook can wait ten seconds for a customer's server that does not answer.
    // They all start at once, so that nobody's mail has to wait for them.
    const isWebhook = ({ body }: Message<JobMessage>) => kindOf(body) === "webhook";
    // Nor should somebody's sign-in code wait for a broadcast and its emails.
    const isBroadcast = ({ body }: Message<JobMessage>) => kindOf(body) === "broadcast";
    const isBulk = ({ body }: Message<JobMessage>) => Boolean(body && "bulk" in body && body.bulk);
    const inTurn = async (waiting: Message<JobMessage>[]) => {
      for (let next = waiting.shift(); next; next = waiting.shift()) await consume(next, ctx);
    };
    const bulk = batch.messages.filter(isBulk);
    await Promise.all([
      inTurn(batch.messages.filter((job) => !isWebhook(job) && !isBroadcast(job) && !isBulk(job))),
      inTurn(batch.messages.filter(isBroadcast)),
      ...Array.from({ length: BULK_AT_ONCE }, () => inTurn(bulk)),
      ...batch.messages.filter(isWebhook).map((message) => consume(message, ctx)),
    ]);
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
