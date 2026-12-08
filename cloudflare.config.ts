import { bindings, defineConfig, defineWorker, triggers } from "cf/config";

/**
 * PaperBoy on Cloudflare Workers.
 *
 * - DB:          D1 (SQLite) - all application state.
 * - ATTACHMENTS: R2 - outbound and inbound attachment bytes.
 * - JOBS:        Queue - message, broadcast and webhook dispatch (replaces BullMQ/Redis).
 * - EMAIL:       Email Sending binding - outbound delivery (replaces Amazon SES).
 * - Inbound:     Email Routing invokes the `email` handler (replaces SES receiving + S3 + Lambda).
 *
 * Secrets (set with `cf workers secrets update`, never committed):
 *   BETTER_AUTH_SECRET, PAPERBOY_DKIM_ENCRYPTION_KEY, PAPERBOY_WEBHOOK_ENCRYPTION_KEY,
 *   PAPERBOY_UNSUBSCRIBE_SIGNING_KEY, PAPERBOY_OPEN_TRACKING_SIGNING_KEY,
 *   PAPERBOY_SHARE_SIGNING_KEY
 */
export default defineConfig({
  worker: defineWorker({
    name: "paperboy",
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    observability: { enabled: true },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ name: "paperboy" }),
      ATTACHMENTS: bindings.r2({ name: "paperboy-attachments" }),
      JOBS: bindings.queue({ name: "paperboy-jobs" }),
      EMAIL: bindings.sendEmail(),
      PAPERBOY_PUBLIC_URL: bindings.text("https://paperboy.yumait.au"),
      BETTER_AUTH_URL: bindings.text("https://paperboy.yumait.au"),
      PAPERBOY_PASSKEY_ORIGIN: bindings.text("https://paperboy.yumait.au"),
      PAPERBOY_PASSKEY_RP_ID: bindings.text("paperboy.yumait.au"),
      PAPERBOY_PUBLIC_SIGNUP_ENABLED: bindings.text("false"),
      PAPERBOY_DEFAULT_TIME_ZONE: bindings.text("Australia/Sydney"),
      PAPERBOY_FIXED_TIME_ZONE: bindings.text("Australia/Sydney"),
      PAPERBOY_ATTACHMENT_STORAGE_DRIVER: bindings.text("r2"),
      BETTER_AUTH_SECRET: bindings.secret(),
      PAPERBOY_DKIM_ENCRYPTION_KEY: bindings.secret(),
      PAPERBOY_WEBHOOK_ENCRYPTION_KEY: bindings.secret(),
      PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: bindings.secret(),
      PAPERBOY_OPEN_TRACKING_SIGNING_KEY: bindings.secret(),
      PAPERBOY_SHARE_SIGNING_KEY: bindings.secret(),
    },
    triggers: [
      triggers.queue({
        name: "paperboy-jobs",
        maxBatchSize: 10,
        deadLetterQueue: "paperboy-jobs-dlq",
      }),
      // Reconcile due messages, scheduled broadcasts, webhook retries and
      // expired leases every minute (the BullMQ maintenance job's role).
      triggers.scheduled({ schedule: "* * * * *" }),
    ],
  }),
});
