export type PaperBoyEnvironment = "live" | "test";
export type PaperBoyDeliveryMode = "live" | "test-sink";
export type PaperBoyMessageStatus = "queued" | "sending" | "sent" | "failed" | "cancelled";
export type PaperBoyOutboundProvider =
  | "smtp"
  | "cloudflare-email"
  | "aws-ses"
  | "azure-email"
  | "test-sink";

export type EmailTag = {
  name: string;
  value: string;
};

export type EmailAttachment = {
  content: string;
  content_id?: string;
  content_type: string;
  filename: string;
};

type SendEmailEnvelope = {
  attachments?: EmailAttachment[];
  bcc?: string | string[];
  cc?: string | string[];
  from: string;
  headers?: Record<string, string>;
  reply_to?: string | string[];
  scheduled_at?: string;
  tags?: EmailTag[];
  to: string | string[];
};

export type SendInlineEmailInput = SendEmailEnvelope & {
  data?: never;
  html?: string;
  subject: string;
  template_id?: never;
  text?: string;
};

export type SendTemplateEmailInput = SendEmailEnvelope & {
  data?: Record<string, unknown>;
  html?: never;
  subject?: never;
  template_id: string;
  text?: never;
};

export type SendEmailInput = SendInlineEmailInput | SendTemplateEmailInput;

export type SendEmailOptions = {
  /** API-key-scoped for 24 hours; replays do not reach the outbound provider. */
  idempotencyKey?: string;
  signal?: AbortSignal;
};

export type GetEmailOptions = {
  signal?: AbortSignal;
};

export type QueuedEmail = {
  id: string;
};

export type StoredAttachment = {
  content_id: string | null;
  content_type: string;
  filename: string;
  id: string;
  size: number;
};

export type Email = {
  attachments: StoredAttachment[];
  attempt_count: number;
  bcc: string[];
  cancelled_at: string | null;
  cc: string[];
  created_at: string;
  delivery_mode: PaperBoyDeliveryMode;
  domain_id: string | null;
  environment: PaperBoyEnvironment;
  failed_at: string | null;
  failure_reason: string | null;
  from: string;
  headers: Record<string, string>;
  html: string | null;
  id: string;
  last_attempt_at: string | null;
  last_error_code: string | null;
  next_attempt_at: string | null;
  object: "email";
  open_tracking_enabled: boolean;
  click_tracking_enabled: boolean;
  provider: PaperBoyOutboundProvider;
  provider_message_id: string | null;
  scheduled_at: string | null;
  sent_at: string | null;
  status: PaperBoyMessageStatus;
  subject: string;
  tags: EmailTag[];
  text: string | null;
  to: string[];
  updated_at: string;
};

type FetchResponse = {
  body?: { cancel?: () => Promise<unknown> } | null;
  headers?: {
    get: (name: string) => string | null;
  };
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

type FetchRequest = {
  body?: string;
  headers: Record<string, string>;
  method: "GET" | "POST";
  signal?: AbortSignal;
};

export type PaperBoyFetch = (
  url: string,
  request: FetchRequest,
) => Promise<FetchResponse>;

export type PaperBoyClientOptions = {
  apiKey: string;
  baseUrl: string;
  fetch?: PaperBoyFetch;
  timeoutMs?: number;
};

type PaperBoyErrorOptions = {
  code: string;
  message: string;
  retryAfterSeconds?: number;
  status: number;
};

export class PaperBoyError extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number | null;
  readonly status: number;

  constructor(options: PaperBoyErrorOptions) {
    super(options.message);
    this.name = "PaperBoyError";
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.status = options.status;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function endpointBase(value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new TypeError("PaperBoy baseUrl must be an absolute HTTP(S) URL.");
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(
      "PaperBoy baseUrl must be an HTTP(S) URL without credentials, query, or fragment.",
    );
  }

  return `${url.toString().replace(/\/+$/, "")}/`;
}

function parseBody(text: string): unknown {
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseRetryAfterHeader(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  const timestampMs = Date.parse(trimmed);
  if (Number.isFinite(timestampMs)) {
    const deltaSeconds = Math.ceil((timestampMs - Date.now()) / 1000);
    return Number.isSafeInteger(deltaSeconds) ? Math.max(0, deltaSeconds) : undefined;
  }
  return undefined;
}

function responseError(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
): PaperBoyError {
  const error = object(body) && object(body.error) ? body.error : null;
  const code = typeof error?.code === "string" ? error.code : "request_failed";
  const message =
    typeof error?.message === "string"
      ? error.message
      : `PaperBoy request failed with HTTP ${status}.`;
  const retryAfterSeconds =
    typeof error?.retry_after_seconds === "number" &&
    Number.isFinite(error.retry_after_seconds) &&
    error.retry_after_seconds >= 0
      ? error.retry_after_seconds
      : parseRetryAfterHeader(retryAfterHeader);

  return new PaperBoyError({ code, message, retryAfterSeconds, status });
}

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_TIMEOUT_MS = 3_600_000;

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function validateTimeoutMs(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw new TypeError(
      `PaperBoy timeoutMs must be a whole number between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return value;
}

function declaredContentLength(response: FetchResponse): number | null {
  const header = response.headers?.get("content-length")?.trim();
  if (!header || !/^\d+$/.test(header)) return null;
  const parsed = Number(header);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export class PaperBoy {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: PaperBoyFetch;
  readonly #timeoutMs: number | undefined;

  constructor(options: PaperBoyClientOptions) {
    if (
      !options ||
      typeof options.apiKey !== "string" ||
      !options.apiKey ||
      options.apiKey.trim() !== options.apiKey ||
      hasControlChars(options.apiKey)
    ) {
      throw new TypeError("PaperBoy apiKey must be a non-empty unpadded string.");
    }

    this.#apiKey = options.apiKey;
    this.#baseUrl = endpointBase(options.baseUrl);
    this.#timeoutMs = validateTimeoutMs(options.timeoutMs);
    this.#fetch =
      options.fetch ??
      ((url, request) => globalThis.fetch(url, request) as Promise<FetchResponse>);
  }

  async #request<T>(path: string, request: Omit<FetchRequest, "headers"> & {
    headers?: Record<string, string>;
  }): Promise<T> {
    const callerSignal = request.signal;
    const timeoutSignal =
      this.#timeoutMs !== undefined
        ? AbortSignal.timeout(this.#timeoutMs)
        : undefined;
    const signal =
      callerSignal && timeoutSignal
        ? AbortSignal.any([callerSignal, timeoutSignal])
        : (callerSignal ?? timeoutSignal);

    let response: FetchResponse;
    let rawText: string;

    try {
      const fetchRequest: FetchRequest = {
        ...(request.body !== undefined ? { body: request.body } : {}),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.#apiKey}`,
          ...request.headers,
        },
        method: request.method,
        ...(signal ? { signal } : {}),
      };
      response = await this.#fetch(
        new URL(path, this.#baseUrl).toString(),
        fetchRequest,
      );
      const contentLength = declaredContentLength(response);
      if (contentLength !== null && contentLength > MAX_RESPONSE_BYTES) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new PaperBoyError({
          code: "response_too_large",
          message: `PaperBoy response exceeded ${MAX_RESPONSE_BYTES} bytes.`,
          status: response.status,
        });
      }
      rawText = await response.text();
    } catch (error) {
      if (error instanceof PaperBoyError) {
        throw error;
      }
      if (timeoutSignal?.aborted) {
        throw new PaperBoyError({
          code: "timeout",
          message: "PaperBoy request timed out.",
          status: 0,
        });
      }
      if (callerSignal?.aborted) {
        throw new PaperBoyError({
          code: "request_aborted",
          message: "PaperBoy request was aborted.",
          status: 0,
        });
      }
      throw new PaperBoyError({
        code: "network_error",
        message: "PaperBoy could not be reached.",
        status: 0,
      });
    }

    const body = parseBody(rawText);

    if (!response.ok) {
      throw responseError(
        response.status,
        body,
        response.headers?.get("retry-after"),
      );
    }
    if (!object(body)) {
      throw new PaperBoyError({
        code: "invalid_response",
        message: "PaperBoy returned an invalid JSON response.",
        status: response.status,
      });
    }

    return body as T;
  }

  send(input: SendEmailInput, options: SendEmailOptions = {}): Promise<QueuedEmail> {
    if (!object(input)) {
      throw new TypeError("PaperBoy email payload must be a JSON object.");
    }
    if (options.idempotencyKey !== undefined) {
      if (
        typeof options.idempotencyKey !== "string" ||
        !options.idempotencyKey ||
        options.idempotencyKey.trim() !== options.idempotencyKey ||
        hasControlChars(options.idempotencyKey)
      ) {
        throw new TypeError(
          "PaperBoy idempotencyKey must be a non-empty unpadded string without control characters.",
        );
      }
    }

    return this.#request<QueuedEmail>("api/v1/emails", {
      body: JSON.stringify(input),
      headers: {
        "Content-Type": "application/json",
        ...(options.idempotencyKey !== undefined
          ? { "Idempotency-Key": options.idempotencyKey }
          : {}),
      },
      method: "POST",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  get(id: string, options: GetEmailOptions = {}): Promise<Email> {
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.trim() !== id ||
      id === "." ||
      id === ".." ||
      hasControlChars(id)
    ) {
      throw new TypeError(
        "PaperBoy email id must be a non-empty unpadded string without dot segments or control characters.",
      );
    }

    return this.#request<Email>(`api/v1/emails/${encodeURIComponent(id)}`, {
      method: "GET",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }
}
