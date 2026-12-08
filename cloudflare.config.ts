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
 * `--mode preview` deploys a separate `paperboy-preview` Worker on workers.dev
 * against preview D1/R2/Queues, so production resources are never touched.
 *
 * Secrets (set with `cf workers secrets update`, never committed):
 *   BETTER_AUTH_SECRET, PAPERBOY_DKIM_ENCRYPTION_KEY, PAPERBOY_WEBHOOK_ENCRYPTION_KEY,
 *   PAPERBOY_UNSUBSCRIBE_SIGNING_KEY, PAPERBOY_OPEN_TRACKING_SIGNING_KEY,
 *   PAPERBOY_SHARE_SIGNING_KEY
 */
const ENVIRONMENTS = {
  preview: {
    name: "paperboy-preview",
    publicUrl: "https://paperboy-preview.yuma-it.workers.dev",
    rpId: "paperboy-preview.yuma-it.workers.dev",
    d1: { id: "cf05025f-d6dd-4838-ba76-6f7f82774369", name: "paperboy-preview" },
    bucket: "paperboy-preview-attachments",
    queue: "paperboy-preview-jobs",
    dlq: "paperboy-preview-jobs-dlq",
    domains: [] as string[],
    // Same onboarded sender domains as production.
    senderDomains:
      "rangeros.com.au,yumait.au,complianceondemand.com.au,snagspot.app,autmin.net,beta.autmin.net,billing.yumait.com.au,yumait.com.au,grick.au,indigi.link,wildtrack360.com.au,connect.yumait.com.au,upload.yumait.com.au,banksia.yumait.au,scopestack.yumait.au",
  },
  production: {
    name: "paperboy",
    publicUrl: "https://paperboy.yumait.au",
    rpId: "paperboy.yumait.au",
    d1: { id: "26e6f808-e04c-4a1f-b731-9240d30a9d89", name: "paperboy" },
    bucket: "paperboy-attachments",
    queue: "paperboy-jobs",
    dlq: "paperboy-jobs-dlq",
    domains: ["paperboy.yumait.au"] as string[],
    // Every From domain onboarded in Cloudflare Email Sending (see docs/cloudflare-cutover.md).
    senderDomains:
      "rangeros.com.au,yumait.au,complianceondemand.com.au,snagspot.app,autmin.net,beta.autmin.net,billing.yumait.com.au,yumait.com.au,grick.au,indigi.link,wildtrack360.com.au,connect.yumait.com.au,upload.yumait.com.au,banksia.yumait.au,scopestack.yumait.au",
  },
} as const;

export default defineConfig(({ mode }) => {
  const target = mode === "preview" ? ENVIRONMENTS.preview : ENVIRONMENTS.production;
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
      domains: [...target.domains],
      env: {
        ASSETS: bindings.assets(),
        DB: bindings.d1(target.d1),
        ATTACHMENTS: bindings.r2({ name: target.bucket }),
        JOBS: bindings.queue({ name: target.queue }),
        EMAIL: bindings.sendEmail(),
        PAPERBOY_PUBLIC_URL: bindings.text(target.publicUrl),
        BETTER_AUTH_URL: bindings.text(target.publicUrl),
        PAPERBOY_PASSKEY_ORIGIN: bindings.text(target.publicUrl),
        PAPERBOY_PASSKEY_RP_ID: bindings.text(target.rpId),
        PAPERBOY_PUBLIC_SIGNUP_ENABLED: bindings.text("false"),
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
          name: target.queue,
          maxBatchSize: 10,
          deadLetterQueue: target.dlq,
        }),
        // Reconcile due messages, scheduled broadcasts, webhook retries and
        // expired leases every minute (the BullMQ maintenance job's role).
        triggers.scheduled({ schedule: "* * * * *" }),
      ],
    }),
  };
});
