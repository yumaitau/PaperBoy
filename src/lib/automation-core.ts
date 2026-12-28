import { withinJsonByteLimit } from "@/lib/json-bounds";

export type AutomationValidationIssue = {
  field: string;
  message: string;
};

export type AutomationErrorCode =
  | "AUTOMATION_EXISTS"
  | "AUTOMATION_NOT_FOUND"
  | "MEMBERSHIP_REQUIRED"
  | "RUN_NOT_FOUND"
  | "VALIDATION_ERROR";

export class AutomationError extends Error {
  constructor(
    readonly code: AutomationErrorCode,
    readonly issues: AutomationValidationIssue[] = [],
  ) {
    super(code);
    this.name = "AutomationError";
  }
}

export type AutomationRecord = {
  createdAt: Date;
  id: string;
  name: string;
  status: "enabled" | "disabled";
  steps: unknown[];
  connections: unknown[];
  triggerEvent: string;
  updatedAt: Date;
};

export type AutomationRunRecord = {
  automationId: string;
  createdAt: Date;
  id: string;
  occurrenceId: string | null;
  status: "completed" | "failed";
  updatedAt: Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalid(field: string, message: string) {
  return { field, message };
}

function automationName(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const name = value.trim();
  return name.length > 0 && name.length <= 120 ? name : null;
}

function automationStatus(value: unknown): "enabled" | "disabled" | null {
  return value === "enabled" || value === "disabled" ? value : null;
}

const MAX_AUTOMATION_CONNECTIONS = 500;
export const MAX_AUTOMATION_GRAPH_BYTES = 256 * 1024;

function withinGraphByteLimit(value: unknown): boolean {
  return withinJsonByteLimit(value, MAX_AUTOMATION_GRAPH_BYTES);
}

function triggerEventFromSteps(steps: unknown[]): string | null {
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (step["type"] !== "trigger") continue;

    const rawEvent = step["event"];
    if (typeof rawEvent !== "string" || /[\u0000-\u001f\u007f]/.test(rawEvent)) {
      continue;
    }
    const event = rawEvent.trim();
    if (event && event.length <= 120) {
      return event;
    }
  }

  return null;
}

/** The steps, or what is wrong with them. */
function parseSteps(value: unknown): { steps: unknown[]; triggerEvent: string } | string {
  if (!Array.isArray(value) || value.length < 1 || value.length > 150) {
    return "Provide a list of 1-150 steps.";
  }
  if (!withinGraphByteLimit(value)) return "The steps must not exceed 256 KiB together.";
  if (value.filter((step) => isRecord(step) && step["type"] === "trigger").length > 1) {
    return "Include only one trigger step. Make another automation for another event.";
  }

  const triggerEvent = triggerEventFromSteps(value);
  return triggerEvent
    ? { steps: value, triggerEvent }
    : 'Include a trigger step that names an event of at most 120 characters, such as {"type": "trigger", "event": "order.paid"}.';
}

export function parseCreateAutomationInput(value: unknown): {
  connections: unknown[];
  name: string;
  status: "enabled" | "disabled";
  steps: unknown[];
  triggerEvent: string;
} {
  if (!isRecord(value)) {
    throw new AutomationError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues: AutomationValidationIssue[] = [];
  for (const field of Object.keys(value)) {
    if (!["connections", "name", "status", "steps"].includes(field)) {
      issues.push(invalid(field, "This field is not supported."));
      if (issues.length >= 100) break;
    }
  }

  const name = automationName(value.name);
  const status =
    value.status === undefined ? "disabled" : automationStatus(value.status);
  const connections = value.connections === undefined ? [] : value.connections;
  const parsed = parseSteps(value.steps);

  if (!name) {
    issues.push(
      invalid("name", "Enter a name of 1-120 characters without control characters."),
    );
  }
  if (!status) {
    issues.push(invalid("status", "Must be enabled or disabled."));
  }
  if (
    !Array.isArray(connections) ||
    connections.length > MAX_AUTOMATION_CONNECTIONS ||
    !withinGraphByteLimit(connections)
  ) {
    issues.push(
      invalid(
        "connections",
        `Use an array of at most ${MAX_AUTOMATION_CONNECTIONS} step connections (max 256 KiB).`,
      ),
    );
  }
  if (typeof parsed === "string") issues.push(invalid("steps", parsed));
  if (issues.length > 0 || !name || !status || typeof parsed === "string") {
    throw new AutomationError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return {
    connections: connections as unknown[],
    name,
    status,
    steps: parsed.steps,
    triggerEvent: parsed.triggerEvent,
  };
}

export function parseUpdateAutomationInput(value: unknown): {
  connections?: unknown[];
  name?: string;
  status?: "enabled" | "disabled";
  steps?: unknown[];
  triggerEvent?: string;
} {
  if (!isRecord(value)) {
    throw new AutomationError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues: AutomationValidationIssue[] = [];
  for (const field of Object.keys(value)) {
    if (!["connections", "name", "status", "steps"].includes(field)) {
      issues.push(invalid(field, "This field is not supported."));
      if (issues.length >= 100) break;
    }
  }
  const result: {
    connections?: unknown[];
    name?: string;
    status?: "enabled" | "disabled";
    steps?: unknown[];
    triggerEvent?: string;
  } = {};

  if (Object.hasOwn(value, "name")) {
    const name = automationName(value.name);
    if (name) result.name = name;
    else {
      issues.push(
        invalid("name", "Enter a name of 1-120 characters without control characters."),
      );
    }
  }

  if (Object.hasOwn(value, "status")) {
    const status = automationStatus(value.status);
    if (status) result.status = status;
    else issues.push(invalid("status", "Must be enabled or disabled."));
  }

  if (Object.hasOwn(value, "connections")) {
    if (
      Array.isArray(value.connections) &&
      value.connections.length <= MAX_AUTOMATION_CONNECTIONS &&
      withinGraphByteLimit(value.connections)
    ) {
      result.connections = value.connections;
    } else {
      issues.push(
        invalid(
          "connections",
          `Use an array of at most ${MAX_AUTOMATION_CONNECTIONS} step connections (max 256 KiB).`,
        ),
      );
    }
  }

  if (Object.hasOwn(value, "steps")) {
    const parsed = parseSteps(value.steps);
    if (typeof parsed === "string") {
      issues.push(invalid("steps", parsed));
    } else {
      result.steps = parsed.steps;
      result.triggerEvent = parsed.triggerEvent;
    }
  }

  if (issues.length === 0 && Object.keys(result).length === 0) {
    issues.push(invalid("body", "Provide name, status, steps, or connections to update."));
  }
  if (issues.length > 0) {
    throw new AutomationError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return result;
}
