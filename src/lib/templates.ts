import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { emailTemplates, orgMembers } from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { byName } from "@/lib/name-order";
import {
  parseCreateTemplateInput,
  parseUpdateTemplateInput,
  previewTemplate,
  renderTemplateForSend,
  TemplateError,
  type TemplatePreview,
  type TemplateRecord,
  type TemplateValidationIssue,
} from "@/lib/template-core";
import { isPostgresErrorCode } from "@/lib/postgres-errors";

const TEMPLATE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const templateSelection = {
  createdAt: emailTemplates.createdAt,
  html: emailTemplates.html,
  id: emailTemplates.id,
  name: emailTemplates.name,
  publishedAt: emailTemplates.publishedAt,
  publishedVersion: emailTemplates.publishedVersion,
  react: emailTemplates.react,
  requiredVariables: emailTemplates.requiredVariables,
  status: emailTemplates.status,
  subject: emailTemplates.subject,
  text: emailTemplates.textBody,
  updatedAt: emailTemplates.updatedAt,
  version: emailTemplates.version,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function membershipQuery(input: { actorUserId: string; orgId: string }) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
}

function assertOrganizationPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new TemplateError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

function actorHasTemplatePermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

async function requireOrganizationPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  const [membership] = await membershipQuery(input);
  assertOrganizationPermission(membership, input.permission);
}

export async function createTemplate(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
}): Promise<TemplateRecord> {
  let definition: ReturnType<typeof parseCreateTemplateInput>;
  try {
    definition = parseCreateTemplateInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "templates.create",
    });
    throw error;
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const actorCanCreate = actorHasTemplatePermission(input, "templates.create");

  try {
    const [[membership], , [created]] = await db.batch([
      membershipQuery(input),
      db.run(sql`
        insert into ${emailTemplates}
          (id, org_id, name, required_variables, subject, html, text, react, status, version, created_at, updated_at)
        select ${id}, ${input.orgId}, ${definition.name},
               ${JSON.stringify(definition.requiredVariables)},
               ${definition.subject}, ${definition.html}, ${definition.text},
               ${definition.react}, 'draft', 1, ${now.getTime()}, ${now.getTime()}
        where ${actorCanCreate}
      `),
      db
        .select(templateSelection)
        .from(emailTemplates)
        .where(eq(emailTemplates.id, id))
        .limit(1),
    ]);
    assertOrganizationPermission(membership, "templates.create");

    if (!created) {
      throw new TemplateError("TEMPLATE_NOT_FOUND");
    }

    return created;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new TemplateError("TEMPLATE_EXISTS");
    }

    throw error;
  }
}

export async function listTemplates(input: {
  actorUserId: string;
  orgId: string;
}): Promise<TemplateRecord[]> {
  const [[membership], rows] = await db.batch([
    membershipQuery(input),
    db
      .select(templateSelection)
      .from(emailTemplates)
      .where(eq(emailTemplates.orgId, input.orgId))
      .orderBy(byName(emailTemplates.name), asc(emailTemplates.id)),
  ]);
  assertOrganizationPermission(membership, "templates.read");
  return rows;
}

export type TemplateSummary = Pick<
  TemplateRecord,
  "createdAt" | "id" | "name" | "publishedAt" | "status" | "subject" | "updatedAt" | "version"
>;

/** The console's lists. A body can be 2 MiB, so they are not read for these. */
export async function listTemplateSummaries(input: {
  actorUserId: string;
  orgId: string;
}): Promise<TemplateSummary[]> {
  const [[membership], rows] = await db.batch([
    membershipQuery(input),
    db
      .select({
        createdAt: emailTemplates.createdAt,
        id: emailTemplates.id,
        name: emailTemplates.name,
        publishedAt: emailTemplates.publishedAt,
        status: emailTemplates.status,
        subject: emailTemplates.subject,
        updatedAt: emailTemplates.updatedAt,
        version: emailTemplates.version,
      })
      .from(emailTemplates)
      .where(eq(emailTemplates.orgId, input.orgId))
      .orderBy(byName(emailTemplates.name), asc(emailTemplates.id)),
  ]);
  assertOrganizationPermission(membership, "templates.read");
  return rows;
}

function templateRowQuery(input: { orgId: string; templateId: string }) {
  return db
    .select(templateSelection)
    .from(emailTemplates)
    .where(
      and(
        eq(emailTemplates.id, input.templateId),
        eq(emailTemplates.orgId, input.orgId),
      ),
    )
    .limit(1);
}

export async function getTemplate(input: {
  actorUserId: string;
  orgId: string;
  templateId: string;
}): Promise<TemplateRecord> {
  if (!TEMPLATE_ID_PATTERN.test(input.templateId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "templates.read",
    });
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }
  const [[membership], [row]] = await db.batch([
    membershipQuery(input),
    templateRowQuery(input),
  ]);
  assertOrganizationPermission(membership, "templates.read");
  if (!row) {
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }
  return row;
}

// D1 has no row locks: version-guarded writes retry when a concurrent edit wins.
const TEMPLATE_WRITE_ATTEMPTS = 5;

export async function updateTemplate(input: {
  actorUserId: string;
  orgId: string;
  /** The version that the change was made to; refuse if there is a newer one. */
  expectedVersion?: number;
  payload: unknown;
  templateId: string;
}): Promise<TemplateRecord> {
  if (!TEMPLATE_ID_PATTERN.test(input.templateId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "templates.update",
    });
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }

  const [[membership], [initial]] = await db.batch([
    membershipQuery(input),
    templateRowQuery(input),
  ]);
  assertOrganizationPermission(membership, "templates.update");

  try {
    for (let attempt = 0; attempt < TEMPLATE_WRITE_ATTEMPTS; attempt += 1) {
      let current: TemplateRecord | undefined;
      if (attempt === 0) {
        current = initial;
      } else {
        const [[retryMembership], [row]] = await db.batch([
          membershipQuery(input),
          templateRowQuery(input),
        ]);
        assertOrganizationPermission(retryMembership, "templates.update");
        current = row;
      }
      if (!current) {
        throw new TemplateError("TEMPLATE_NOT_FOUND");
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
        throw new TemplateError("TEMPLATE_CHANGED");
      }
      const definition = parseUpdateTemplateInput(input.payload, current);
      const [[writeMembership], [updated]] = await db.batch([
        membershipQuery(input),
        db
          .update(emailTemplates)
          .set({
            html: definition.html,
            name: definition.name,
            react: definition.react,
            requiredVariables: definition.requiredVariables,
            subject: definition.subject,
            textBody: definition.text,
            updatedAt: new Date(),
            version: current.version + 1,
          })
          .where(
            and(
              eq(emailTemplates.id, input.templateId),
              eq(emailTemplates.orgId, input.orgId),
              eq(emailTemplates.version, current.version),
              actorHasTemplatePermission(input, "templates.update"),
            ),
          )
          .returning(templateSelection),
      ]);
      assertOrganizationPermission(writeMembership, "templates.update");

      if (updated) {
        return updated;
      }
    }

    throw new TemplateError("TEMPLATE_NOT_FOUND");
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new TemplateError("TEMPLATE_EXISTS");
    }

    throw error;
  }
}

export async function publishTemplate(input: {
  actorUserId: string;
  /** The version that was looked at; refuse to publish another. */
  expectedVersion?: number;
  now?: Date;
  orgId: string;
  templateId: string;
}): Promise<TemplateRecord> {
  if (!TEMPLATE_ID_PATTERN.test(input.templateId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "templates.update",
    });
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }

  const [[membership], [initial]] = await db.batch([
    membershipQuery(input),
    templateRowQuery(input),
  ]);
  assertOrganizationPermission(membership, "templates.update");
  const now = input.now ?? new Date();

  for (let attempt = 0; attempt < TEMPLATE_WRITE_ATTEMPTS; attempt += 1) {
    let template: TemplateRecord | undefined;
    if (attempt === 0) {
      template = initial;
    } else {
      const [[retryMembership], [row]] = await db.batch([
        membershipQuery(input),
        templateRowQuery(input),
      ]);
      assertOrganizationPermission(retryMembership, "templates.update");
      template = row;
    }
    if (!template) {
      throw new TemplateError("TEMPLATE_NOT_FOUND");
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== template.version) {
      throw new TemplateError("TEMPLATE_CHANGED");
    }
    if (template.status === "published") {
      return template;
    }

    const [[writeMembership], [published]] = await db.batch([
      membershipQuery(input),
      db
        .update(emailTemplates)
        .set({
          publishedAt: now,
          publishedVersion: template.version,
          status: "published",
          updatedAt: now,
        })
        .where(
          and(
            eq(emailTemplates.id, input.templateId),
            eq(emailTemplates.orgId, input.orgId),
            eq(emailTemplates.version, template.version),
            ne(emailTemplates.status, "published"),
            actorHasTemplatePermission(input, "templates.update"),
          ),
        )
        .returning(templateSelection),
    ]);
    assertOrganizationPermission(writeMembership, "templates.update");

    if (published) {
      return published;
    }
  }

  throw new TemplateError("TEMPLATE_NOT_FOUND");
}

export async function duplicateTemplate(input: {
  actorUserId: string;
  orgId: string;
  templateId: string;
}): Promise<TemplateRecord> {
  if (!TEMPLATE_ID_PATTERN.test(input.templateId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "templates.create",
    });
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }
  const [[membership], [source]] = await db.batch([
    membershipQuery(input),
    templateRowQuery(input),
  ]);
  assertOrganizationPermission(membership, "templates.create");
  if (!source) {
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }

  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const rawName =
        attempt === 0 ? `Copy of ${source.name}` : `Copy ${attempt + 1} of ${source.name}`;
      let boundedName = rawName.slice(0, 120);
      if (/[\ud800-\udbff]$/.test(boundedName)) {
        boundedName = boundedName.slice(0, -1);
      }
      boundedName = boundedName.trimEnd();
      try {
        const nowMs = Date.now();
        const [[writeMembership], [created]] = await db.batch([
          membershipQuery(input),
          db
            .insert(emailTemplates)
            .select(
              db
                .select({
                  id: sql`${crypto.randomUUID()}`.as("id"),
                  orgId: sql`${input.orgId}`.as("org_id"),
                  name: sql`${boundedName}`.as("name"),
                  requiredVariables: sql`${JSON.stringify(source.requiredVariables)}`.as("required_variables"),
                  subject: sql`${source.subject}`.as("subject"),
                  html: sql`${source.html}`.as("html"),
                  textBody: sql`${source.text}`.as("text"),
                  react: sql`${source.react}`.as("react"),
                  status: sql`'draft'`.as("status"),
                  version: sql`1`.as("version"),
                  publishedVersion: sql`null`.as("published_version"),
                  publishedAt: sql`null`.as("published_at"),
                  createdAt: sql`${nowMs}`.as("created_at"),
                  updatedAt: sql`${nowMs}`.as("updated_at"),
                })
                .from(sql`(select 1)`)
                .where(actorHasTemplatePermission(input, "templates.create")),
            )
            // Skip occupied copy names without raising before the next attempt.
            .onConflictDoNothing()
            .returning(templateSelection),
        ]);
        assertOrganizationPermission(writeMembership, "templates.create");

        if (!created) {
          continue;
        }

        return created;
      } catch (error) {
        if (isUniqueViolation(error) && attempt < 9) continue;
        throw error;
      }
    }

    throw new TemplateError("TEMPLATE_EXISTS");
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new TemplateError("TEMPLATE_EXISTS");
    }

    throw error;
  }
}

export function requirePublishedTemplate(template: {
  status: string;
}): void {
  if (template.status !== "published") {
    throw new TemplateError("TEMPLATE_NOT_PUBLISHED");
  }
}

export async function deleteTemplate(input: {
  actorUserId: string;
  orgId: string;
  templateId: string;
}): Promise<void> {
  if (!TEMPLATE_ID_PATTERN.test(input.templateId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "templates.delete",
    });
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }

  const [[membership], deleted] = await db.batch([
    membershipQuery(input),
    db
      .delete(emailTemplates)
      .where(
        and(
          eq(emailTemplates.id, input.templateId),
          eq(emailTemplates.orgId, input.orgId),
          actorHasTemplatePermission(input, "templates.delete"),
        ),
      )
      .returning({ id: emailTemplates.id }),
  ]);
  assertOrganizationPermission(membership, "templates.delete");

  if (deleted.length !== 1) {
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }
}

async function renderStoredTemplate(input: {
  data: unknown;
  orgId: string;
  templateId: string;
}) {
  const [template] = await db
    .select({
      html: emailTemplates.html,
      requiredVariables: emailTemplates.requiredVariables,
      status: emailTemplates.status,
      subject: emailTemplates.subject,
      text: emailTemplates.textBody,
    })
    .from(emailTemplates)
    .where(
      and(
        eq(emailTemplates.id, input.templateId),
        eq(emailTemplates.orgId, input.orgId),
      ),
    )
    .limit(1);

  if (!template) {
    throw new TemplateError("TEMPLATE_NOT_FOUND");
  }

  requirePublishedTemplate(template);

  return renderTemplateForSend(template, input.data);
}

export async function previewStoredTemplate(input: {
  actorUserId: string;
  data: unknown;
  orgId: string;
  templateId: string;
}): Promise<TemplatePreview> {
  const template = await getTemplate(input);
  return previewTemplate(template, input.data);
}

export async function materializeTemplateSendPayload(input: {
  orgId: string;
  payload: unknown;
}): Promise<unknown> {
  if (!isRecord(input.payload)) {
    return input.payload;
  }

  const hasTemplateId = Object.hasOwn(input.payload, "template_id");
  const hasData = Object.hasOwn(input.payload, "data");

  if (!hasTemplateId) {
    if (hasData) {
      throw new TemplateError("VALIDATION_ERROR", [
        {
          field: "data",
          message: "Provide template_id when sending template data.",
        },
      ]);
    }

    return input.payload;
  }

  const issues: TemplateValidationIssue[] = [];
  const templateId = input.payload.template_id;

  if (typeof templateId !== "string" || !TEMPLATE_ID_PATTERN.test(templateId)) {
    issues.push({ field: "template_id", message: "Provide a valid template UUID." });
  }

  for (const field of ["subject", "html", "text"] as const) {
    if (Object.hasOwn(input.payload, field)) {
      issues.push({
        field,
        message: "Do not combine inline content with template_id.",
      });
    }
  }

  if (issues.length > 0 || typeof templateId !== "string") {
    throw new TemplateError("VALIDATION_ERROR", issues);
  }

  const rendered = await renderStoredTemplate({
    data: hasData ? input.payload.data : {},
    orgId: input.orgId,
    templateId,
  });
  const prepared = { ...input.payload };
  delete prepared.template_id;
  delete prepared.data;
  delete prepared.subject;
  delete prepared.html;
  delete prepared.text;
  prepared.subject = rendered.subject;

  if (rendered.html !== null) {
    prepared.html = rendered.html;
  }

  if (rendered.text !== null) {
    prepared.text = rendered.text;
  }

  return prepared;
}

export type { TemplateDefinition, TemplateRecord } from "@/lib/template-core";
