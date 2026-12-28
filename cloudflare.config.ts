import { bindings, defineConfig, defineWorker, triggers } from "cf/config";
import { deploymentSettings } from "./scripts/deployment-settings.ts";

/**
 * PaperBoy on Cloudflare Workers.
 *
 * - DB:          D1 (SQLite) - all application state.
 * - ATTACHMENTS: R2 - outbound and inbound attachment bytes.
 * - JOBS:        Queue - message, broadcast and webhook dispatch (replaces BullMQ/Redis).
 * - EMAIL:       Email Sending binding - outbound delivery (replaces Amazon SES).
 * - Inbound:     Email Routing invokes the `email` handler (replaces SES receiving + S3 + Lambda).
 *
 * Which address, database, and sender domains to use comes from
 * scripts/deployment-settings.ts, never from this file. `--mode preview` builds
 * a separate `paperboy-preview` Worker with its own D1, R2, and Queues, so
 * production resources are never touched.
 *
 * Secrets (set with `cf workers secrets update`, never committed):
 *   BETTER_AUTH_SECRET, PAPERBOY_DKIM_ENCRYPTION_KEY, PAPERBOY_WEBHOOK_ENCRYPTION_KEY,
 *   PAPERBOY_UNSUBSCRIBE_SIGNING_KEY, PAPERBOY_OPEN_TRACKING_SIGNING_KEY,
 *   PAPERBOY_SHARE_SIGNING_KEY
 */
export default defineConfig(({ mode }) => {
  const target = deploymentSettings(mode === "preview" ? "preview" : "production");
  const queue = `${target.name}-jobs`;
  return {
    worker: defineWorker({
      name: target.name,
      entrypoint: "./worker/index.ts",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      assets: {
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
      },
      observability: { enabled: true },
      // Every request asks the database several times. Next to a caller on another
      // continent, the Worker would wait for an ocean crossing each time.
      placement: target.placementRegion ? { region: target.placementRegion } : { mode: "smart" },
      domains: target.domains,
      env: {
        ASSETS: bindings.assets(),
        DB: bindings.d1({ id: target.d1Id, name: target.name }),
        ATTACHMENTS: bindings.r2({ name: `${target.name}-attachments` }),
        JOBS: bindings.queue({ name: queue }),
        EMAIL: bindings.sendEmail(),
        PAPERBOY_PUBLIC_URL: bindings.text(target.publicUrl),
        BETTER_AUTH_URL: bindings.text(target.publicUrl),
        PAPERBOY_PASSKEY_ORIGIN: bindings.text(target.publicUrl),
        PAPERBOY_PASSKEY_RP_ID: bindings.text(new URL(target.publicUrl).hostname),
        PAPERBOY_PUBLIC_SIGNUP_ENABLED: bindings.text(target.signUp),
        PAPERBOY_DEFAULT_TIME_ZONE: bindings.text("Australia/Sydney"),
        PAPERBOY_FIXED_TIME_ZONE: bindings.text("Australia/Sydney"),
        PAPERBOY_ATTACHMENT_STORAGE_DRIVER: bindings.text("r2"),
        PAPERBOY_ATTACHMENT_S3_PREFIX: bindings.text("attachments"),
        PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: bindings.text(target.senderDomains),
        BETTER_AUTH_SECRET: bindings.secret(),
        PAPERBOY_DKIM_ENCRYPTION_KEY: bindings.secret(),
        PAPERBOY_WEBHOOK_ENCRYPTION_KEY: bindings.secret(),
        PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: bindings.secret(),
        PAPERBOY_OPEN_TRACKING_SIGNING_KEY: bindings.secret(),
        PAPERBOY_SHARE_SIGNING_KEY: bindings.secret(),
      },
      triggers: [
        triggers.queue({
          name: queue,
          maxBatchSize: 10,
          // Hand over at once. By default a queue holds each email for up to five
          // seconds to fill a batch, and somebody may be waiting for a sign-in code.
          maxBatchTimeout: 0,
          // The cron makes up for a lost job, but nothing does for a bounce or a
          // complaint, so go on for hours. The default is three tries in a row.
          maxRetries: 100,
          deadLetterQueue: `${queue}-dlq`,
        }),
        // Reconcile due messages, scheduled broadcasts, webhook retries and
        // expired leases every minute (the BullMQ maintenance job's role).
        triggers.scheduled({ schedule: "* * * * *" }),
      ],
    }),
  };
});
