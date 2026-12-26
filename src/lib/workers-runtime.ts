/**
 * Cloudflare Workers runtime detection and bindings, shared by provider
 * configuration and adapters. Kept free of Node-only imports.
 */

type BindingContent = ArrayBuffer | ArrayBufferView | string;

/** Structural subset of workers-types `EmailAttachment`. */
export type BindingAttachment =
  | {
      content: BindingContent;
      contentId: string;
      disposition: "inline";
      filename: string;
      type: string;
    }
  | {
      content: BindingContent;
      contentId?: undefined;
      disposition: "attachment";
      filename: string;
      type: string;
    };

/** A display name is only documented in object form, never as `Name <address>`. */
export type BindingAddress = string | { email: string; name: string };

/** Structural subset of workers-types `EmailMessageBuilder` that PaperBoy sends. */
export type CloudflareEmailBuilder = {
  attachments?: BindingAttachment[];
  bcc?: BindingAddress[];
  cc?: BindingAddress[];
  from: BindingAddress;
  headers?: Record<string, string>;
  html?: string;
  replyTo?: BindingAddress;
  subject: string;
  text?: string;
  to: BindingAddress[];
};

/** Structural subset of workers-types `SendEmail` (the `send_email` binding). */
export type CloudflareEmailBinding = {
  send(message: CloudflareEmailBuilder): Promise<{ messageId: string }>;
};

type PaperBoyEnv = { EMAIL?: unknown };

function workerEnv(): PaperBoyEnv | null {
  // Set by `bindWorkerEnv` (src/db/index.ts) in every Worker entry handler.
  return (
    (globalThis as { __PAPERBOY_ENV__?: PaperBoyEnv }).__PAPERBOY_ENV__ ?? null
  );
}

/** The Workers `EMAIL` send_email binding, or null outside Workers / when unbound. */
export function workerEmailBinding(): CloudflareEmailBinding | null {
  const binding = workerEnv()?.EMAIL;
  return binding &&
    typeof binding === "object" &&
    typeof (binding as { send?: unknown }).send === "function"
    ? (binding as CloudflareEmailBinding)
    : null;
}

/**
 * True inside the Cloudflare Workers runtime, where raw TCP SMTP (nodemailer)
 * cannot run. workerd identifies itself through `navigator.userAgent`.
 */
export function isWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}
