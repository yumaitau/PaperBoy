import { asciiLower } from "@/lib/ascii";
import { contentBytes, MAX_ROW_CONTENT_BYTES } from "@/lib/row-size";

export const MAX_TEMPLATE_NAME_LENGTH = 120;
export const MAX_TEMPLATE_SUBJECT_LENGTH = 998;
export const MAX_TEMPLATE_BODY_LENGTH = 2 * 1024 * 1024;
export const MAX_TEMPLATE_REACT_LENGTH = 512 * 1024;
export const MAX_TEMPLATE_DATA_BYTES = 256 * 1024;

export type TemplateValidationIssue = {
  field: string;
  message: string;
};

export type TemplateErrorCode =
  | "MEMBERSHIP_REQUIRED"
  | "MISSING_REQUIRED_VARIABLES"
  | "TEMPLATE_CHANGED"
  | "TEMPLATE_EXISTS"
  | "TEMPLATE_NOT_FOUND"
  | "TEMPLATE_NOT_PUBLISHED"
  | "VALIDATION_ERROR";

export class TemplateError extends Error {
  constructor(
    readonly code: TemplateErrorCode,
    readonly issues: TemplateValidationIssue[] = [],
  ) {
    super(code);
    this.name = "TemplateError";
  }
}

export type TemplateStatus = "draft" | "published";

export type TemplateDefinition = {
  html: string | null;
  name: string;
  react: string | null;
  requiredVariables: string[];
  subject: string;
  text: string | null;
};

export type TemplateRecord = TemplateDefinition & {
  createdAt: Date;
  id: string;
  publishedAt: Date | null;
  publishedVersion: number | null;
  status: TemplateStatus;
  updatedAt: Date;
  version: number;
};

export type RenderedTemplate = {
  html: string | null;
  subject: string;
  text: string | null;
};

export type TemplatePreview = RenderedTemplate & {
  missingVariables: string[];
};

const TEMPLATE_FIELDS = new Set([
  "html",
  "name",
  "react",
  "required_variables",
  "subject",
  "text",
]);
const TEMPLATE_PATH_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
const TEMPLATE_TOKEN_PATTERN = /{{\s*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)\s*}}/g;
const FORBIDDEN_PATH_PARTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasForbiddenPathPart(path: string): boolean {
  const parts = path.split(".");
  return (
    path.length > 256 ||
    parts.some(
      (part) => part.length > 64 || FORBIDDEN_PATH_PARTS.has(part),
    )
  );
}

function validVariablePath(path: string): boolean {
  return TEMPLATE_PATH_PATTERN.test(path) && !hasForbiddenPathPart(path);
}

/**
 * HTML without the braces of its style sheets, but with their variables. Minified
 * CSS ends in "}}", or "}}}", which has nothing to do with templates.
 */
function withoutStyleBraces(html: string): string {
  const lower = asciiLower(html);
  let checked = "";
  let cursor = 0;
  for (;;) {
    const open = lower.indexOf("<style", cursor);
    if (open === -1) return checked + html.slice(cursor);
    const close = lower.indexOf("</style", open);
    const end = close === -1 ? html.length : close;
    const variables = html.slice(open, end).match(TEMPLATE_TOKEN_PATTERN) ?? [];
    checked += `${html.slice(cursor, open)} ${variables.join(" ")} `;
    if (close === -1) return checked;
    cursor = close;
  }
}

function validTemplateSyntax(source: string): boolean {
  if (source.includes("{{{") || source.includes("}}}")) {
    return false;
  }

  let cursor = 0;

  while (cursor < source.length) {
    const open = source.indexOf("{{", cursor);
    const strayClose = source.indexOf("}}", cursor);

    if (open === -1) {
      return strayClose === -1;
    }

    if (strayClose !== -1 && strayClose < open) {
      return false;
    }

    const close = source.indexOf("}}", open + 2);

    if (close === -1) {
      return false;
    }

    const inner = source.slice(open + 2, close);

    if (inner.includes("{{") || !validVariablePath(inner.trim())) {
      return false;
    }

    cursor = close + 2;
  }

  return true;
}

function variablePathsFromSources(sources: Array<string | null>): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  for (const source of sources) {
    if (!source) {
      continue;
    }

    const matcher = new RegExp(TEMPLATE_TOKEN_PATTERN.source, "g");

    for (const match of source.matchAll(matcher)) {
      const path = match[1];

      if (!seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    }
  }

  return paths;
}

function parseRequiredVariables(
  value: unknown,
  issues: TemplateValidationIssue[],
): string[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    issues.push({
      field: "required_variables",
      message: "Must be an array of dotted variable paths.",
    });
    return [];
  }

  if (value.length > 100) {
    issues.push({
      field: "required_variables",
      message: "Declare at most 100 required variables.",
    });
  }

  const paths: string[] = [];
  const seen = new Set<string>();

  value.slice(0, 100).forEach((candidate, index) => {
    const path =
      typeof candidate === "string" && !/[\u0000-\u001f\u007f]/.test(candidate)
        ? candidate.trim()
        : "";

    if (!path || !validVariablePath(path)) {
      issues.push({
        field: `required_variables.${index}`,
        message:
          "Use a dotted path such as reader.name with letter-led segments of at most 64 characters.",
      });
      return;
    }

    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  });

  return paths;
}

function validateVariableRelationships(
  variables: string[],
  requiredVariables: string[],
  issues: TemplateValidationIssue[],
): void {
  const referenced = new Set(variables);

  for (const required of requiredVariables) {
    if (!referenced.has(required)) {
      issues.push({
        field: "required_variables",
        message: `${required} must appear in the subject, HTML, or plain-text template.`,
      });
    }
  }

  const sorted = [...variables].sort();

  for (let index = 0; index < sorted.length - 1; index += 1) {
    const parent = sorted[index];
    const child = sorted[index + 1];

    if (child.startsWith(`${parent}.`)) {
      issues.push({
        field: "body",
        message: `Do not reference both ${parent} and its nested path ${child}.`,
      });
    }
  }
}

function validateSyntax(
  source: string,
  field: "html" | "subject" | "text",
  issues: TemplateValidationIssue[],
): void {
  if (!validTemplateSyntax(field === "html" ? withoutStyleBraces(source) : source)) {
    issues.push({
      field,
      message:
        "Use only double-brace variables such as {{reader.name}}. Helpers, sections, triple braces, and expressions are not supported.",
    });
  }
}

function parseName(
  value: unknown,
  issues: TemplateValidationIssue[],
): string {
  const rawName = typeof value === "string" ? value : "";
  const name = rawName.trim();

  if (
    !name ||
    name.length > MAX_TEMPLATE_NAME_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(rawName)
  ) {
    issues.push({
      field: "name",
      message: `Enter a name of at most ${MAX_TEMPLATE_NAME_LENGTH} characters without control characters.`,
    });
  }

  return name;
}

function parseSubject(
  value: unknown,
  issues: TemplateValidationIssue[],
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_TEMPLATE_SUBJECT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    issues.push({
      field: "subject",
      message: `Enter a single-line subject of at most ${MAX_TEMPLATE_SUBJECT_LENGTH} characters.`,
    });
    return typeof value === "string" ? value : "";
  }

  validateSyntax(value, "subject", issues);
  return value;
}

function parseBody(
  value: unknown,
  field: "html" | "text",
  issues: TemplateValidationIssue[],
): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (typeof value !== "string") {
    issues.push({ field, message: "Must be a string or null." });
    return null;
  }

  if (value.length > MAX_TEMPLATE_BODY_LENGTH) {
    issues.push({
      field,
      message: "Must be non-empty and no larger than 2 MiB.",
    });
    return value;
  }

  if (value.trim().length === 0) {
    issues.push({
      field,
      message: "Must be non-empty and no larger than 2 MiB.",
    });
  } else if (value.includes("\0")) {
    // Not allowed in mail, and SQLite measures text only up to the first one.
    issues.push({ field, message: "Must not contain null characters." });
  }

  validateSyntax(value, field, issues);
  return value;
}

function parseReactSource(
  value: unknown,
  issues: TemplateValidationIssue[],
): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (typeof value !== "string") {
    issues.push({ field: "react", message: "Must be a string or null." });
    return null;
  }

  if (value.length > MAX_TEMPLATE_REACT_LENGTH) {
    issues.push({
      field: "react",
      message: "Must be no larger than 512 KiB.",
    });
  }

  return value;
}

function definitionFromValues(input: {
  html: unknown;
  name: unknown;
  react: unknown;
  required_variables: unknown;
  subject: unknown;
  text: unknown;
}): TemplateDefinition {
  const issues: TemplateValidationIssue[] = [];
  const definition = {
    html: parseBody(input.html, "html", issues),
    name: parseName(input.name, issues),
    react: parseReactSource(input.react, issues),
    requiredVariables: parseRequiredVariables(
      input.required_variables,
      issues,
    ),
    subject: parseSubject(input.subject, issues),
    text: parseBody(input.text, "text", issues),
  };

  if (!definition.html && !definition.text) {
    issues.push({
      field: "body",
      message: "Provide non-empty html or text template content.",
    });
  }
  if (contentBytes(...Object.values(definition)) > MAX_ROW_CONTENT_BYTES) {
    issues.push({
      field: "body",
      message: "The HTML, text, and React source must not exceed 1.95 MB together.",
    });
  }

  const variables = variablePathsFromSources([
    definition.subject.length <= MAX_TEMPLATE_SUBJECT_LENGTH
      ? definition.subject
      : null,
    definition.html && definition.html.length <= MAX_TEMPLATE_BODY_LENGTH
      ? definition.html
      : null,
    definition.text && definition.text.length <= MAX_TEMPLATE_BODY_LENGTH
      ? definition.text
      : null,
  ]);
  validateVariableRelationships(
    variables,
    definition.requiredVariables,
    issues,
  );

  if (issues.length > 0) {
    throw new TemplateError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return definition;
}

function templateObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TemplateError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const unsupported = Object.keys(value).filter(
    (field) => !TEMPLATE_FIELDS.has(field),
  );

  if (unsupported.length > 0) {
    throw new TemplateError(
      "VALIDATION_ERROR",
      unsupported.slice(0, 100).map((field) => ({
        field,
        message: "This field is not supported.",
      })),
    );
  }

  return value;
}

export function parseCreateTemplateInput(value: unknown): TemplateDefinition {
  const input = templateObject(value);

  return definitionFromValues({
    html: input.html,
    name: input.name,
    react: input.react,
    required_variables: input.required_variables,
    subject: input.subject,
    text: input.text,
  });
}

export function parseUpdateTemplateInput(
  value: unknown,
  current: TemplateDefinition,
): TemplateDefinition {
  const input = templateObject(value);

  if (Object.keys(input).length === 0) {
    throw new TemplateError("VALIDATION_ERROR", [
      { field: "body", message: "Provide at least one template field." },
    ]);
  }

  return definitionFromValues({
    html: Object.hasOwn(input, "html") ? input.html : current.html,
    name: Object.hasOwn(input, "name") ? input.name : current.name,
    react: Object.hasOwn(input, "react") ? input.react : current.react,
    required_variables: Object.hasOwn(input, "required_variables")
      ? input.required_variables
      : current.requiredVariables,
    subject: Object.hasOwn(input, "subject")
      ? input.subject
      : current.subject,
    text: Object.hasOwn(input, "text") ? input.text : current.text,
  });
}

export function templateVariablePaths(
  template: Pick<TemplateDefinition, "html" | "subject" | "text">,
): string[] {
  return variablePathsFromSources([
    template.subject,
    template.html,
    template.text,
  ]);
}

export function templateSampleData(
  template: Pick<TemplateDefinition, "html" | "subject" | "text">,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};

  for (const path of templateVariablePaths(template)) {
    const parts = path.split(".");
    let target = data;

    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        target[part] = `Example ${path}`;
        return;
      }

      const existing = target[part];

      if (isRecord(existing)) {
        target = existing;
      } else {
        const child: Record<string, unknown> = {};
        target[part] = child;
        target = child;
      }
    });
  }

  return data;
}

function validateTemplateData(data: unknown): Record<string, unknown> {
  if (!isRecord(data)) {
    throw new TemplateError("VALIDATION_ERROR", [
      { field: "data", message: "Must be a JSON object." },
    ]);
  }

  const issues: TemplateValidationIssue[] = [];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let rawChars = 0;
  let exceedsDataLimit = false;

  function visit(value: unknown, path: string, depth: number): void {
    if (issues.length >= 25 || exceedsDataLimit) {
      return;
    }

    nodes += 1;

    if (nodes > 10_000 || depth > 16) {
      issues.push({
        field: "data",
        message: "Template data is too deeply nested or complex.",
      });
      return;
    }

    if (value === null) {
      return;
    }

    if (typeof value === "string") {
      rawChars += value.length;
      if (rawChars > MAX_TEMPLATE_DATA_BYTES) {
        exceedsDataLimit = true;
      }
      return;
    }

    if (typeof value === "boolean") {
      return;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        issues.push({ field: path, message: "Must be a finite number." });
      }
      return;
    }

    if (!isRecord(value)) {
      issues.push({
        field: path,
        message: "Use JSON objects and scalar string, number, boolean, or null values. Arrays are not supported.",
      });
      return;
    }

    if (seen.has(value)) {
      issues.push({ field: path, message: "Circular data is not supported." });
      return;
    }

    seen.add(value);

    for (const [key, child] of Object.entries(value)) {
      if (issues.length >= 25) {
        break;
      }

      const displayKey = key.length > 64 ? `${key.slice(0, 64)}…` : key;
      const childPath = path ? `${path}.${displayKey}` : displayKey;

      if (
        key.length > 64 ||
        !/^[A-Za-z][A-Za-z0-9_]*$/.test(key) ||
        FORBIDDEN_PATH_PARTS.has(key)
      ) {
        issues.push({
          field: childPath,
          message: "Use safe letter-led keys containing only letters, numbers, and underscores.",
        });
        continue;
      }

      rawChars += key.length;
      if (rawChars > MAX_TEMPLATE_DATA_BYTES) {
        exceedsDataLimit = true;
        break;
      }

      visit(child, childPath, depth + 1);
    }

    seen.delete(value);
  }

  visit(data, "data", 0);

  if (
    issues.length === 0 &&
    (exceedsDataLimit ||
      Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_TEMPLATE_DATA_BYTES)
  ) {
    issues.push({
      field: "data",
      message: "Must not exceed 256 KiB.",
    });
  }

  if (issues.length > 0) {
    throw new TemplateError("VALIDATION_ERROR", issues.slice(0, 25));
  }

  return data;
}

function lookup(data: Record<string, unknown>, path: string): unknown {
  let value: unknown = data;

  for (const part of path.split(".")) {
    if (!isRecord(value) || !Object.hasOwn(value, part)) {
      return null;
    }

    value = value[part];
  }

  if (isRecord(value)) {
    throw new TemplateError("VALIDATION_ERROR", [
      {
        field: `data.${path}`,
        message: "A referenced variable must resolve to a scalar value.",
      },
    ]);
  }

  return value;
}

function scalarText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderSource(
  source: string,
  data: Record<string, unknown>,
  htmlEscape: boolean,
  field: "html" | "subject" | "text",
  maxLength: number,
): string {
  const replacements = new Map<string, string>();

  function replacement(path: string): string {
    const cached = replacements.get(path);

    if (cached !== undefined) {
      return cached;
    }

    const text = scalarText(lookup(data, path));
    const rendered = htmlEscape ? escapeHtml(text) : text;
    replacements.set(path, rendered);
    return rendered;
  }

  let renderedLength = source.length;
  const sizingPattern = new RegExp(TEMPLATE_TOKEN_PATTERN.source, "g");

  for (const match of source.matchAll(sizingPattern)) {
    const path = match[1];
    renderedLength += replacement(path).length - match[0].length;

    if (renderedLength > maxLength) {
      throw new TemplateError("VALIDATION_ERROR", [
        {
          field,
          message:
            field === "subject"
              ? "Rendered subject must not exceed 998 characters."
              : "Rendered content must not exceed 2 MiB.",
        },
      ]);
    }
  }

  const renderingPattern = new RegExp(TEMPLATE_TOKEN_PATTERN.source, "g");
  const rendered = source.replace(renderingPattern, (_token, path: string) => {
    return replacement(path);
  });

  if (field === "subject" && /[\u0000-\u001f\u007f]/.test(rendered)) {
    throw new TemplateError("VALIDATION_ERROR", [
      {
        field: "subject",
        message: "Rendered subject must be a single line without control characters.",
      },
    ]);
  }

  return rendered;
}

type RenderableTemplate = Pick<
  TemplateDefinition,
  "html" | "subject" | "text"
> & {
  requiredVariables?: readonly string[];
};

export function previewTemplate(
  template: RenderableTemplate,
  rawData: unknown,
): TemplatePreview {
  const definition = definitionFromValues({
    html: template.html,
    name: "Stored template",
    react: null,
    required_variables: template.requiredVariables ?? [],
    subject: template.subject,
    text: template.text,
  });
  const data = validateTemplateData(rawData);

  const missingVariables = definition.requiredVariables.filter(
    (path) => lookup(data, path) === null,
  );

  return {
    html: definition.html
      ? renderSource(
          definition.html,
          data,
          true,
          "html",
          MAX_TEMPLATE_BODY_LENGTH,
        )
      : null,
    missingVariables,
    subject: renderSource(
      definition.subject,
      data,
      false,
      "subject",
      MAX_TEMPLATE_SUBJECT_LENGTH,
    ),
    text: definition.text
      ? renderSource(
          definition.text,
          data,
          false,
          "text",
          MAX_TEMPLATE_BODY_LENGTH,
        )
      : null,
  };
}

export function renderTemplate(
  template: RenderableTemplate,
  rawData: unknown,
): RenderedTemplate {
  const { missingVariables: _missingVariables, ...rendered } = previewTemplate(
    template,
    rawData,
  );
  return rendered;
}

export function renderTemplateForSend(
  template: RenderableTemplate,
  rawData: unknown,
): RenderedTemplate {
  const { missingVariables, ...rendered } = previewTemplate(template, rawData);

  if (missingVariables.length > 0) {
    throw new TemplateError(
      "MISSING_REQUIRED_VARIABLES",
      missingVariables.map((path) => ({
        field: `data.${path}`,
        message: "This required template variable is missing.",
      })),
    );
  }

  return rendered;
}
