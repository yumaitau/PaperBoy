import { sql } from "drizzle-orm";
import {
  check,
  customType,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ApiKeyAuditAction, ApiKeyAuditDetails } from "@/lib/api-key-audit-core";
import type { DomainDnsCheckSnapshot } from "@/lib/domain-core";
import type { DkimKeyStatus } from "@/lib/dkim-core";
import type {
  EmailTag,
  MessageDeliveryMode,
  MessageStatus,
} from "@/lib/email-core";
import type {
  LiveOutboundProvider,
  OutboundProvider,
} from "@/lib/outbound-provider-core";
import type {
  BroadcastRecipientStatus,
  BroadcastStatus,
} from "@/lib/broadcast-core";
import type { FeedbackClassification } from "@/lib/feedback-core";
import type { SuppressionReason } from "@/lib/suppression-core";
import type { WebhookDeliveryStatus } from "@/lib/webhook-core";


// Monotonic event ordering key (replaces the Postgres bigserial). Milliseconds
// scaled by 1000, clamped strictly above the previous value in this isolate,
// keeps events strictly ordered even within the same millisecond or slight
// clock jitter.
let lastEventSequence = 0;
export function nextEventSequence(): number {
  const next = Math.max(Date.now() * 1000, lastEventSequence + 1);
  lastEventSequence = next;
  return next;
}

// JSON columns are stored as TEXT and (de)serialised by Drizzle.
const json = (name: string) => text(name, { mode: "json" });
// Timestamps are stored as integer milliseconds since the epoch.
const timestamp = (name: string, _options?: unknown) =>
  integer(name, { mode: "timestamp_ms" });
const boolean = (name: string) => integer(name, { mode: "boolean" });
// UUIDs are stored as canonical lowercase text. SQLite compares text exactly,
// so values are lowercased on the way in: callers may send either case.
const uuid = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => value.toLowerCase(),
});
const nowMs = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

export const orgs = sqliteTable("orgs", {
  id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
  name: text("name").notNull(),
  liveRateLimitPerMinute: integer("live_rate_limit_per_minute"),
  outboundProvider: text("outbound_provider")
    .$type<LiveOutboundProvider>()
    .default("smtp")
    .notNull(),
  openTrackingEnabled: boolean("open_tracking_enabled")
    .default(false)
    .notNull(),
  testRateLimitPerMinute: integer("test_rate_limit_per_minute"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(nowMs)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .default(nowMs)
    .notNull(),
}, (table) => [
  check(
    "orgs_live_rate_limit_check",
    sql`${table.liveRateLimitPerMinute} is null or ${table.liveRateLimitPerMinute} between 1 and 1000000`,
  ),
  check(
    "orgs_outbound_provider_check",
    sql`${table.outboundProvider} in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email')`,
  ),
  check(
    "orgs_test_rate_limit_check",
    sql`${table.testRateLimitPerMinute} is null or ${table.testRateLimitPerMinute} between 1 and 1000000`,
  ),
  check(
    "orgs_rate_limit_order_check",
    sql`${table.liveRateLimitPerMinute} is null or ${table.testRateLimitPerMinute} is null or ${table.testRateLimitPerMinute} > ${table.liveRateLimitPerMinute}`,
  ),
]);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    timezone: text("timezone").default("Australia/Sydney").notNull(),
    twoFactorEnabled: boolean("two_factor_enabled").default(false).notNull(),
    defaultOrgId: uuid("default_org_id").references(() => orgs.id, {
      onDelete: "set null",
    }),
    activeOrgId: uuid("active_org_id").references(() => orgs.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    uniqueIndex("users_default_org_id_unique").on(table.defaultOrgId),
    index("users_active_org_id_idx").on(table.activeOrgId),
  ],
);

export const twoFactors = sqliteTable(
  "two_factors",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    verified: boolean("verified").default(true).notNull(),
    failedVerificationCount: integer("failed_verification_count")
      .default(0)
      .notNull(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("two_factors_user_id_unique").on(table.userId),
    index("two_factors_secret_idx").on(table.secret),
    check(
      "two_factors_failed_verification_count_check",
      sql`${table.failedVerificationCount} >= 0`,
    ),
  ],
);

export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("passkeys_user_id_idx").on(table.userId),
    uniqueIndex("passkeys_credential_id_unique").on(table.credentialID),
    check("passkeys_counter_check", sql`${table.counter} >= 0`),
  ],
);

export const orgMembers = sqliteTable(
  "org_members",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").default("member").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("org_members_org_id_user_id_unique").on(
      table.orgId,
      table.userId,
    ),
    index("org_members_org_id_idx").on(table.orgId),
    index("org_members_user_id_idx").on(table.userId),
    check(
      "org_members_role_check",
      sql`${table.role} in ('owner', 'admin', 'agency', 'member')`,
    ),
  ],
);

export const orgInvites = sqliteTable(
  "org_invites",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    tokenHash: text("token_hash"),
    role: text("role").default("member").notNull(),
    invitedByUserId: text("invited_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    acceptedByUserId: text("accepted_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("org_invites_org_id_email_unique").on(
      table.orgId,
      table.email,
    ),
    index("org_invites_org_id_idx").on(table.orgId),
    index("org_invites_email_idx").on(table.email),
    uniqueIndex("org_invites_token_hash_unique").on(table.tokenHash),
    check(
      "org_invites_token_hash_check",
      sql`${table.tokenHash} is null or length(${table.tokenHash}) = 64 and ${table.tokenHash} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "org_invites_role_check",
      sql`${table.role} in ('admin', 'agency', 'member')`,
    ),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("sessions_token_unique").on(table.token),
    index("sessions_user_id_idx").on(table.userId),
  ],
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("accounts_user_id_idx").on(table.userId),
  ],
);

export const verifications = sqliteTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("verifications_identifier_idx").on(table.identifier),
  ],
);

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyId: text("key_id").notNull(),
    keyHash: text("key_hash").notNull(),
    environment: text("environment").default("live").notNull(),
    scopes: json("scopes").$type<string[]>(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // Null means the key never expires.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Legacy soft delete from before keys were hard-deleted; new deletes remove the row.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("api_keys_key_id_unique").on(table.keyId),
    uniqueIndex("api_keys_key_hash_unique").on(table.keyHash),
    index("api_keys_org_id_idx").on(table.orgId),
    check(
      "api_keys_environment_check",
      sql`${table.environment} in ('live', 'test')`,
    ),
  ],
);

export const apiKeyAuditEvents = sqliteTable(
  "api_key_audit_events",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    // No foreign key: deleted keys must keep their audit history.
    apiKeyId: uuid("api_key_id").notNull(),
    action: text("action").$type<ApiKeyAuditAction>().notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set when the change was made with another API key.
    viaApiKeyId: uuid("via_api_key_id"),
    // Key state after the event, so the row reads correctly once the key is gone.
    keyName: text("key_name").notNull(),
    keyPublicId: text("key_public_id").notNull(),
    environment: text("environment").notNull(),
    scopes: json("scopes").$type<string[]>(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    details: json("details").$type<ApiKeyAuditDetails | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    index("api_key_audit_events_org_created_idx").on(
      table.orgId,
      table.createdAt,
    ),
    index("api_key_audit_events_api_key_id_idx").on(table.apiKeyId),
    check(
      "api_key_audit_events_action_check",
      sql`${table.action} in ('created', 'updated', 'revoked', 'deleted')`,
    ),
  ],
);

export const sendRateLimitWindows = sqliteTable(
  "send_rate_limit_windows",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    environment: text("environment").notNull(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true })
      .notNull(),
    acceptedCount: integer("accepted_count").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("send_rate_limit_windows_org_environment_unique").on(
      table.orgId,
      table.environment,
    ),
    check(
      "send_rate_limit_windows_environment_check",
      sql`${table.environment} in ('live', 'test')`,
    ),
    check(
      "send_rate_limit_windows_accepted_count_check",
      sql`${table.acceptedCount} between 1 and 1000000`,
    ),
  ],
);

export const awsSesRateLimitStates = sqliteTable(
  "aws_ses_rate_limit_states",
  {
    scopeHash: text("scope_hash").primaryKey(),
    nextAvailableAt: timestamp("next_available_at", { withTimezone: true })
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    check(
      "aws_ses_rate_limit_states_scope_hash_check",
      sql`length(${table.scopeHash}) = 64 and ${table.scopeHash} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const awsSesSendReservations = sqliteTable(
  "aws_ses_send_reservations",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    scopeHash: text("scope_hash")
      .notNull()
      .references(() => awsSesRateLimitStates.scopeHash, {
        onDelete: "cascade",
      }),
    reservationKey: text("reservation_key").notNull(),
    recipientCount: integer("recipient_count").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("aws_ses_send_reservations_scope_key_unique").on(
      table.scopeHash,
      table.reservationKey,
    ),
    index("aws_ses_send_reservations_scope_scheduled_at_idx").on(
      table.scopeHash,
      table.scheduledAt,
    ),
    check(
      "aws_ses_send_reservations_scope_hash_check",
      sql`length(${table.scopeHash}) = 64 and ${table.scopeHash} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "aws_ses_send_reservations_reservation_key_check",
      sql`length(${table.reservationKey}) = 64 and ${table.reservationKey} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "aws_ses_send_reservations_recipient_count_check",
      sql`${table.recipientCount} between 1 and 2500`,
    ),
  ],
);

export const domains = sqliteTable(
  "domains",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    outboundProvider: text("outbound_provider").$type<LiveOutboundProvider>(),
    clickTrackingEnabled: boolean("click_tracking_enabled")
      .default(false)
      .notNull(),
    clickTrackingSubdomain: text("click_tracking_subdomain"),
    status: text("status").default("pending").notNull(),
    verificationToken: uuid("verification_token")
      .$defaultFn(() => crypto.randomUUID())
      .notNull(),
    dnsChecks: json("dns_checks").$type<DomainDnsCheckSnapshot>(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("domains_org_id_name_unique").on(table.orgId, table.name),
    uniqueIndex("domains_verification_token_unique").on(
      table.verificationToken,
    ),
    index("domains_name_idx").on(table.name),
    check(
      "domains_status_check",
      sql`${table.status} in ('pending', 'verified')`,
    ),
    check(
      "domains_outbound_provider_check",
      sql`${table.outboundProvider} is null or ${table.outboundProvider} in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email')`,
    ),
  ],
);

export const domainDkimKeys = sqliteTable(
  "domain_dkim_keys",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    domainId: uuid("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "cascade" }),
    selector: text("selector").notNull(),
    publicKey: text("public_key").notNull(),
    encryptedPrivateKey: text("encrypted_private_key"),
    status: text("status").$type<DkimKeyStatus>().default("pending").notNull(),
    dnsStatus: text("dns_status").default("unchecked").notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("domain_dkim_keys_domain_id_selector_unique").on(
      table.domainId,
      table.selector,
    ),
    uniqueIndex("domain_dkim_keys_domain_id_active_unique")
      .on(table.domainId)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex("domain_dkim_keys_domain_id_pending_unique")
      .on(table.domainId)
      .where(sql`${table.status} = 'pending'`),
    uniqueIndex("domain_dkim_keys_domain_id_retiring_unique")
      .on(table.domainId)
      .where(sql`${table.status} = 'retiring'`),
    index("domain_dkim_keys_domain_id_idx").on(table.domainId),
    check(
      "domain_dkim_keys_status_check",
      sql`${table.status} in ('pending', 'active', 'retiring', 'retired')`,
    ),
    check(
      "domain_dkim_keys_dns_status_check",
      sql`${table.dnsStatus} in ('unchecked', 'matched', 'missing', 'error', 'pending')`,
    ),
    check(
      "domain_dkim_keys_private_key_state_check",
      sql`(${table.status} = 'retired' and ${table.encryptedPrivateKey} is null) or (${table.status} <> 'retired' and ${table.encryptedPrivateKey} is not null)`,
    ),
  ],
);

export const emailTemplates = sqliteTable(
  "email_templates",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    requiredVariables: json("required_variables")
      .$type<string[]>()
      .default(sql`'[]'`)
      .notNull(),
    subject: text("subject").notNull(),
    html: text("html"),
    textBody: text("text"),
    react: text("react"),
    status: text("status").$type<"draft" | "published">().default("draft").notNull(),
    version: integer("version").default(1).notNull(),
    publishedVersion: integer("published_version"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("email_templates_org_id_name_unique").on(
      table.orgId,
      sql`lower(${table.name})`,
    ),
    index("email_templates_org_id_idx").on(table.orgId),
    check(
      "email_templates_name_length_check",
      sql`length(trim(${table.name})) between 1 and 120`,
    ),
    check(
      "email_templates_required_variables_array_check",
      sql`json_type(${table.requiredVariables}) = 'array'`,
    ),
    check(
      "email_templates_subject_length_check",
      sql`length(trim(${table.subject})) between 1 and 998 and instr(${table.subject}, char(13)) = 0 and instr(${table.subject}, char(10)) = 0`,
    ),
    check(
      "email_templates_html_length_check",
      sql`${table.html} is null or length(${table.html}) between 1 and 2097152`,
    ),
    check(
      "email_templates_text_length_check",
      sql`${table.textBody} is null or length(${table.textBody}) between 1 and 2097152`,
    ),
    check(
      "email_templates_body_check",
      sql`${table.html} is not null or ${table.textBody} is not null`,
    ),
    check(
      "email_templates_status_check",
      sql`${table.status} in ('draft', 'published')`,
    ),
    check(
      "email_templates_version_check",
      sql`${table.version} >= 1`,
    ),
    check(
      "email_templates_published_state_check",
      sql`(${table.status} = 'published' and ${table.publishedVersion} is not null and ${table.publishedAt} is not null and ${table.publishedVersion} between 1 and ${table.version}) or (${table.status} <> 'published' and ${table.publishedVersion} is null and ${table.publishedAt} is null)`,
    ),
    check(
      "email_templates_react_length_check",
      sql`${table.react} is null or length(${table.react}) between 1 and 524288`,
    ),
  ],
);

export const emailSuppressions = sqliteTable(
  "email_suppressions",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    reason: text("reason")
      .$type<SuppressionReason>()
      .default("manual")
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("email_suppressions_org_id_email_unique").on(
      table.orgId,
      table.email,
    ),
    // Newest-first listing. The unique (org_id, email) index covers org_id alone.
    index("email_suppressions_org_id_updated_at_idx").on(
      table.orgId,
      table.updatedAt,
    ),
    check(
      "email_suppressions_email_check",
      sql`length(${table.email}) between 3 and 254 and lower(${table.email}) = ${table.email}`,
    ),
    check(
      "email_suppressions_reason_check",
      sql`${table.reason} in ('manual', 'unsubscribed', 'bounced', 'complained')`,
    ),
  ],
);

export const audiences = sqliteTable(
  "audiences",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("audiences_org_id_name_unique").on(
      table.orgId,
      sql`lower(${table.name})`,
    ),
    index("audiences_org_id_created_at_idx").on(table.orgId, table.createdAt),
    check(
      "audiences_name_length_check",
      sql`length(trim(${table.name})) between 1 and 120`,
    ),
  ],
);

export const contacts = sqliteTable(
  "contacts",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    audienceId: uuid("audience_id").references(() => audiences.id, {
      onDelete: "cascade",
    }),
    email: text("email").notNull(),
    name: text("name"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    properties: json("properties")
      .$type<Record<string, string | number | boolean>>()
      .default(sql`'{}'`)
      .notNull(),
    unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("contacts_audience_id_email_unique").on(
      table.audienceId,
      table.email,
    ),
    uniqueIndex("contacts_org_id_email_unique")
      .on(table.orgId, sql`lower(${table.email})`)
      .where(sql`${table.audienceId} is null`),
    // Serves lookups by address and the listing order; also covers org_id alone.
    index("contacts_org_id_email_id_idx").on(table.orgId, table.email, table.id),
    index("contacts_audience_id_created_at_idx").on(
      table.audienceId,
      table.createdAt,
    ),
    check(
      "contacts_email_check",
      sql`length(${table.email}) between 3 and 254 and lower(${table.email}) = ${table.email}`,
    ),
    check(
      "contacts_name_length_check",
      sql`${table.name} is null or length(trim(${table.name})) between 1 and 200`,
    ),
    check(
      "contacts_first_name_length_check",
      sql`${table.firstName} is null or length(trim(${table.firstName})) between 1 and 200`,
    ),
    check(
      "contacts_last_name_length_check",
      sql`${table.lastName} is null or length(trim(${table.lastName})) between 1 and 200`,
    ),
    check(
      "contacts_properties_object_check",
      sql`json_type(${table.properties}) = 'object'`,
    ),
  ],
);

export const segments = sqliteTable(
  "segments",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("segments_org_id_name_unique").on(
      table.orgId,
      sql`lower(${table.name})`,
    ),
    index("segments_org_id_created_at_idx").on(table.orgId, table.createdAt),
    check(
      "segments_name_length_check",
      sql`length(trim(${table.name})) between 1 and 120`,
    ),
  ],
);

export const topics = sqliteTable(
  "topics",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    defaultSubscription: text("default_subscription").notNull(),
    description: text("description"),
    visibility: text("visibility").default("private").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("topics_org_id_name_unique").on(
      table.orgId,
      sql`lower(${table.name})`,
    ),
    index("topics_org_id_created_at_idx").on(table.orgId, table.createdAt),
    check(
      "topics_name_length_check",
      sql`length(trim(${table.name})) between 1 and 50`,
    ),
    check(
      "topics_default_subscription_check",
      sql`${table.defaultSubscription} in ('opt_in', 'opt_out')`,
    ),
    check(
      "topics_description_length_check",
      sql`${table.description} is null or length(${table.description}) between 1 and 200`,
    ),
    check(
      "topics_visibility_check",
      sql`${table.visibility} in ('public', 'private')`,
    ),
  ],
);

export const contactProperties = sqliteTable(
  "contact_properties",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    type: text("type").notNull(),
    fallbackValue: text("fallback_value"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("contact_properties_org_id_key_unique").on(
      table.orgId,
      sql`lower(${table.key})`,
    ),
    index("contact_properties_org_id_idx").on(table.orgId),
    check(
      "contact_properties_key_check",
      sql`length(${table.key}) between 1 and 50 and ${table.key} not glob '*[^A-Za-z0-9_]*'`,
    ),
    check(
      "contact_properties_type_check",
      sql`${table.type} in ('string', 'number')`,
    ),
  ],
);

export const contactSegments = sqliteTable(
  "contact_segments",
  {
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    segmentId: uuid("segment_id")
      .notNull()
      .references(() => segments.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("contact_segments_contact_id_segment_id_unique").on(
      table.contactId,
      table.segmentId,
    ),
    index("contact_segments_segment_id_idx").on(table.segmentId),
  ],
);

export const contactTopics = sqliteTable(
  "contact_topics",
  {
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    topicId: uuid("topic_id")
      .notNull()
      .references(() => topics.id, { onDelete: "cascade" }),
    subscription: text("subscription").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("contact_topics_contact_id_topic_id_unique").on(
      table.contactId,
      table.topicId,
    ),
    index("contact_topics_topic_id_idx").on(table.topicId),
    check(
      "contact_topics_subscription_check",
      sql`${table.subscription} in ('opt_in', 'opt_out')`,
    ),
  ],
);

export const contactImports = sqliteTable(
  "contact_imports",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    status: text("status").default("completed").notNull(),
    fileName: text("file_name"),
    totalRows: integer("total_rows").default(0).notNull(),
    createdRows: integer("created_rows").default(0).notNull(),
    updatedRows: integer("updated_rows").default(0).notNull(),
    skippedRows: integer("skipped_rows").default(0).notNull(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("contact_imports_org_id_created_at_idx").on(
      table.orgId,
      table.createdAt,
    ),
    check(
      "contact_imports_status_check",
      sql`${table.status} in ('queued', 'in_progress', 'completed', 'failed')`,
    ),
  ],
);

export const broadcasts = sqliteTable(
  "broadcasts",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    apiKeyId: uuid("api_key_id")
      .references(() => apiKeys.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    sourceAudienceId: uuid("source_audience_id").references(
      () => audiences.id,
      { onDelete: "set null" },
    ),
    sourceTemplateId: uuid("source_template_id").references(
      () => emailTemplates.id,
      { onDelete: "set null" },
    ),
    name: text("name").notNull(),
    from: text("from").notNull(),
    templateName: text("template_name").notNull(),
    templateRequiredVariables: json("template_required_variables")
      .$type<string[]>()
      .default(sql`'[]'`)
      .notNull(),
    templateSubject: text("template_subject").notNull(),
    templateHtml: text("template_html"),
    templateText: text("template_text"),
    environment: text("environment")
      .$type<"live" | "test">()
      .notNull(),
    status: text("status").$type<BroadcastStatus>().default("running").notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("broadcasts_org_id_created_at_idx").on(table.orgId, table.createdAt),
    index("broadcasts_status_created_at_idx").on(table.status, table.createdAt),
    index("broadcasts_status_scheduled_for_idx").on(
      table.status,
      table.scheduledFor,
    ),
    check(
      "broadcasts_name_length_check",
      sql`length(trim(${table.name})) between 1 and 120`,
    ),
    check(
      "broadcasts_from_length_check",
      sql`length(${table.from}) between 3 and 320`,
    ),
    check(
      "broadcasts_status_check",
      sql`${table.status} in ('scheduled', 'running', 'paused', 'completed', 'cancelled')`,
    ),
    check(
      "broadcasts_scheduled_for_check",
      sql`${table.status} <> 'scheduled' or ${table.scheduledFor} is not null`,
    ),
    check(
      "broadcasts_environment_check",
      sql`${table.environment} in ('live', 'test')`,
    ),
    check(
      "broadcasts_template_required_variables_array_check",
      sql`json_type(${table.templateRequiredVariables}) = 'array'`,
    ),
    check(
      "broadcasts_template_body_check",
      sql`${table.templateHtml} is not null or ${table.templateText} is not null`,
    ),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    domainId: uuid("domain_id").references(() => domains.id, {
      onDelete: "set null",
    }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    from: text("from").notNull(),
    to: json("to").$type<string[]>().notNull(),
    cc: json("cc").$type<string[]>().default(sql`'[]'`).notNull(),
    bcc: json("bcc").$type<string[]>().default(sql`'[]'`).notNull(),
    headers: json("headers")
      .$type<Record<string, string>>()
      .default(sql`'{}'`)
      .notNull(),
    replyTo: json("reply_to").$type<string[]>().default(sql`'[]'`).notNull(),
    subject: text("subject").notNull(),
    html: text("html"),
    textBody: text("text"),
    tags: json("tags")
      .$type<EmailTag[]>()
      .default(sql`'[]'`)
      .notNull(),
    environment: text("environment").default("test").notNull(),
    deliveryMode: text("delivery_mode")
      .$type<MessageDeliveryMode>()
      .default("test-sink")
      .notNull(),
    outboundProvider: text("outbound_provider")
      .$type<OutboundProvider>()
      .default("test-sink")
      .notNull(),
    providerMessageId: text("provider_message_id"),
    openTrackingEnabled: boolean("open_tracking_enabled")
      .default(false)
      .notNull(),
    clickTrackingEnabled: boolean("click_tracking_enabled")
      .default(false)
      .notNull(),
    idempotencyKey: text("idempotency_key"),
    requestHash: text("request_hash"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    status: text("status").$type<MessageStatus>().default("queued").notNull(),
    attemptCount: integer("attempt_count").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    workerId: text("worker_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("messages_api_key_id_idempotency_key_unique")
      .on(table.apiKeyId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    index("messages_org_id_idx").on(table.orgId),
    index("messages_org_id_created_at_id_idx").on(
      table.orgId,
      table.createdAt,
      table.id,
    ),
    index("messages_org_id_status_created_at_id_idx").on(
      table.orgId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index("messages_org_id_domain_id_created_at_id_idx").on(
      table.orgId,
      table.domainId,
      table.createdAt,
      table.id,
    ),
    index("messages_domain_id_idx").on(table.domainId),
    // Finds the message that a provider's bounce or complaint is about.
    index("messages_provider_message_id_idx")
      .on(table.providerMessageId)
      .where(sql`${table.providerMessageId} is not null`),
    index("messages_created_at_idx").on(table.createdAt),
    index("messages_status_created_at_idx").on(table.status, table.createdAt),
    index("messages_status_next_attempt_at_created_at_idx").on(
      table.status,
      table.nextAttemptAt,
      table.createdAt,
    ),
    check(
      "messages_status_check",
      sql`${table.status} in ('queued', 'sending', 'sent', 'failed', 'cancelled')`,
    ),
    check(
      "messages_environment_check",
      sql`${table.environment} in ('live', 'test')`,
    ),
    check(
      "messages_delivery_mode_check",
      sql`${table.deliveryMode} in ('live', 'test-sink')`,
    ),
    check(
      "messages_outbound_provider_check",
      sql`${table.outboundProvider} in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email', 'test-sink')`,
    ),
    check(
      "messages_provider_mode_check",
      sql`(${table.deliveryMode} = 'test-sink' and ${table.outboundProvider} = 'test-sink') or (${table.deliveryMode} = 'live' and ${table.outboundProvider} <> 'test-sink')`,
    ),
    check(
      "messages_to_array_check",
      sql`json_type(${table.to}) = 'array'`,
    ),
    check(
      "messages_cc_array_check",
      sql`json_type(${table.cc}) = 'array'`,
    ),
    check(
      "messages_bcc_array_check",
      sql`json_type(${table.bcc}) = 'array'`,
    ),
    check(
      "messages_headers_object_check",
      sql`json_type(${table.headers}) = 'object'`,
    ),
    check(
      "messages_reply_to_array_check",
      sql`json_type(${table.replyTo}) = 'array'`,
    ),
    check(
      "messages_tags_array_check",
      sql`json_type(${table.tags}) = 'array'`,
    ),
    check(
      "messages_body_check",
      sql`${table.html} is not null or ${table.textBody} is not null`,
    ),
    check(
      "messages_idempotency_state_check",
      sql`(${table.idempotencyKey} is null and ${table.requestHash} is null) or (${table.idempotencyKey} is not null and length(${table.requestHash}) = 64 and ${table.requestHash} not glob '*[^0-9a-f]*')`,
    ),
    check(
      "messages_idempotency_key_length_check",
      sql`${table.idempotencyKey} is null or length(${table.idempotencyKey}) between 1 and 256`,
    ),
    check(
      "messages_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "messages_worker_id_check",
      sql`${table.workerId} is null or (length(${table.workerId}) between 1 and 128 and not (${table.workerId} glob '*[' || char(1) || '-' || char(31) || char(127) || ']*'))`,
    ),
    check(
      "messages_last_error_code_check",
      sql`${table.lastErrorCode} is null or length(${table.lastErrorCode}) between 1 and 128 and ${table.lastErrorCode} glob '[a-z0-9]*' and ${table.lastErrorCode} not glob '*[^a-z0-9_:-]*'`,
    ),
    check(
      "messages_failure_reason_check",
      sql`${table.failureReason} is null or length(${table.failureReason}) between 1 and 1000`,
    ),
    check(
      "messages_worker_lease_state_check",
      sql`(${table.status} = 'sending' and ${table.attemptCount} > 0 and ${table.lastAttemptAt} is not null and ${table.workerId} is not null and ${table.leaseExpiresAt} is not null) or (${table.status} <> 'sending' and ${table.workerId} is null and ${table.leaseExpiresAt} is null)`,
    ),
    check(
      "messages_sent_state_check",
      sql`(${table.status} = 'sent' and ${table.sentAt} is not null) or (${table.status} <> 'sent' and ${table.sentAt} is null)`,
    ),
    check(
      "messages_failed_state_check",
      sql`(${table.status} = 'failed' and ${table.failedAt} is not null and ${table.failureReason} is not null) or (${table.status} <> 'failed' and ${table.failedAt} is null)`,
    ),
    check(
      "messages_cancelled_state_check",
      sql`(${table.status} = 'cancelled' and ${table.cancelledAt} is not null and ${table.sentAt} is null and ${table.failedAt} is null) or (${table.status} <> 'cancelled' and ${table.cancelledAt} is null)`,
    ),
  ],
);

export const broadcastRecipients = sqliteTable(
  "broadcast_recipients",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    broadcastId: uuid("broadcast_id")
      .notNull()
      .references(() => broadcasts.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    messageId: uuid("message_id").references(() => messages.id, {
      onDelete: "set null",
    }),
    position: integer("position").notNull(),
    email: text("email").notNull(),
    data: json("data")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'`)
      .notNull(),
    status: text("status")
      .$type<BroadcastRecipientStatus>()
      .default("pending")
      .notNull(),
    failureCode: text("failure_code"),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("broadcast_recipients_broadcast_id_position_unique").on(
      table.broadcastId,
      table.position,
    ),
    uniqueIndex("broadcast_recipients_broadcast_id_email_unique").on(
      table.broadcastId,
      table.email,
    ),
    index("broadcast_recipients_broadcast_id_status_position_idx").on(
      table.broadcastId,
      table.status,
      table.position,
    ),
    index("broadcast_recipients_message_id_idx").on(table.messageId),
    index("broadcast_recipients_contact_id_idx").on(table.contactId),
    check(
      "broadcast_recipients_position_check",
      sql`${table.position} >= 0`,
    ),
    check(
      "broadcast_recipients_email_check",
      sql`length(${table.email}) between 3 and 254 and lower(${table.email}) = ${table.email}`,
    ),
    check(
      "broadcast_recipients_data_object_check",
      sql`json_type(${table.data}) = 'object'`,
    ),
    check(
      "broadcast_recipients_status_check",
      sql`${table.status} in ('pending', 'processing', 'queued', 'suppressed', 'failed', 'cancelled')`,
    ),
  ],
);

export const messageAttachments = sqliteTable(
  "message_attachments",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    contentId: text("content_id"),
    byteSize: integer("byte_size").notNull(),
    contentSha256: text("content_sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("message_attachments_storage_key_unique").on(
      table.storageKey,
    ),
    uniqueIndex("message_attachments_message_id_position_unique").on(
      table.messageId,
      table.position,
    ),
    index("message_attachments_message_id_idx").on(table.messageId),
    check(
      "message_attachments_position_check",
      sql`${table.position} between 0 and 99`,
    ),
    check(
      "message_attachments_byte_size_check",
      sql`${table.byteSize} between 1 and 10485760`,
    ),
    check(
      "message_attachments_content_sha256_check",
      sql`length(${table.contentSha256}) = 64 and ${table.contentSha256} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "message_attachments_filename_length_check",
      sql`length(${table.filename}) between 1 and 255`,
    ),
    check(
      "message_attachments_content_type_check",
      sql`${table.contentType} glob '?*/?*' and ${table.contentType} not glob '*[^A-Za-z0-9!#$&^_.+/-]*' and ${table.contentType} not glob '*/*/*'`,
    ),
    check(
      "message_attachments_content_id_check",
      // C fixes whitespace to ASCII HT–CR and space. Keep the legacy storage
      // contract; outbound validation separately rejects JS whitespace and ';'.
      sql`${table.contentId} is null or (length(${table.contentId}) between 1 and 256 and not (${table.contentId} glob '*[ <>,' || char(9) || char(10) || char(11) || char(12) || char(13) || ']*'))`,
    ),
  ],
);

export const events = sqliteTable(
  "events",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    sequence: integer("sequence").notNull().$defaultFn(() => nextEventSequence()),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    type: text("type")
      .$type<
        | "queued"
        | "delivered"
        | "deferred"
        | "bounced"
        | "complained"
        | "opened"
        | "clicked"
        | "scheduled"
        | "cancelled"
      >()
      .notNull(),
    data: json("data")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    index("events_message_id_created_at_sequence_idx").on(
      table.messageId,
      table.createdAt,
      table.sequence,
    ),
    uniqueIndex("events_message_id_opened_unique")
      .on(table.messageId)
      .where(sql`${table.type} = 'opened'`),
    uniqueIndex("events_message_id_clicked_unique")
      .on(table.messageId)
      .where(sql`${table.type} = 'clicked'`),
    check(
      "events_type_check",
      sql`${table.type} in ('queued', 'delivered', 'deferred', 'bounced', 'complained', 'opened', 'clicked', 'scheduled', 'cancelled')`,
    ),
    check(
      "events_data_object_check",
      sql`json_type(${table.data}) = 'object'`,
    ),
  ],
);

export const feedbackIngestions = sqliteTable(
  "feedback_ingestions",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    reportSha256: text("report_sha256").notNull(),
    recipient: text("recipient").notNull(),
    classification: text("classification")
      .$type<FeedbackClassification>()
      .notNull(),
    status: text("status"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("feedback_ingestions_event_id_unique").on(table.eventId),
    uniqueIndex("feedback_ingestions_report_recipient_unique").on(
      table.reportSha256,
      table.messageId,
      table.recipient,
      table.classification,
    ),
    index("feedback_ingestions_org_id_created_at_idx").on(
      table.orgId,
      table.createdAt,
    ),
    index("feedback_ingestions_message_id_created_at_idx").on(
      table.messageId,
      table.createdAt,
    ),
    check(
      "feedback_ingestions_report_sha256_check",
      sql`length(${table.reportSha256}) = 64 and ${table.reportSha256} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "feedback_ingestions_recipient_check",
      sql`length(${table.recipient}) between 3 and 254 and lower(${table.recipient}) = ${table.recipient}`,
    ),
    check(
      "feedback_ingestions_classification_check",
      sql`${table.classification} in ('hard_bounce', 'soft_bounce', 'complaint')`,
    ),
    check(
      "feedback_ingestions_status_check",
      sql`${table.status} is null or (${table.status} glob '[245].[0-9]*.[0-9]*' and ${table.status} not glob '*[^0-9.]*' and length(${table.status}) between 5 and 9)`,
    ),
  ],
);

export const providerEventIngestions = sqliteTable(
  "provider_event_ingestions",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    provider: text("provider").$type<LiveOutboundProvider>().notNull(),
    providerEventId: text("provider_event_id").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    suppressionCount: integer("suppression_count").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("provider_event_ingestions_event_id_unique").on(table.eventId),
    uniqueIndex("provider_event_ingestions_provider_event_unique").on(
      table.orgId,
      table.provider,
      table.providerEventId,
    ),
    index("provider_event_ingestions_message_created_at_idx").on(
      table.messageId,
      table.createdAt,
    ),
    check(
      "provider_event_ingestions_provider_check",
      sql`${table.provider} in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email')`,
    ),
    check(
      "provider_event_ingestions_provider_event_id_check",
      sql`length(${table.providerEventId}) between 1 and 1000 and not (${table.providerEventId} glob '*[' || char(1) || '-' || char(31) || char(127) || ']*')`,
    ),
    check(
      "provider_event_ingestions_payload_sha256_check",
      sql`length(${table.payloadSha256}) = 64 and ${table.payloadSha256} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "provider_event_ingestions_suppression_count_check",
      sql`${table.suppressionCount} between 0 and 50`,
    ),
  ],
);

export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    url: text("url").notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("webhook_endpoints_org_id_idx").on(table.orgId),
    check(
      "webhook_endpoints_url_length_check",
      sql`length(${table.url}) between 1 and 2048`,
    ),
    check(
      "webhook_endpoints_encrypted_secret_length_check",
      sql`length(${table.encryptedSecret}) between 32 and 1024`,
    ),
  ],
);

export const receivedEmails = sqliteTable(
  "received_emails",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    domainId: uuid("domain_id").references(() => domains.id, {
      onDelete: "set null",
    }),
    environment: text("environment").default("test").notNull(),
    from: text("from").notNull(),
    to: json("to").$type<string[]>().notNull(),
    cc: json("cc").$type<string[]>().default(sql`'[]'`).notNull(),
    bcc: json("bcc").$type<string[]>().default(sql`'[]'`).notNull(),
    /** Where the sender wants answers, such as the customer behind a contact form. */
    replyTo: json("reply_to").$type<string[]>().default(sql`'[]'`).notNull(),
    subject: text("subject").notNull(),
    html: text("html"),
    textBody: text("text"),
    rfc822MessageId: text("rfc822_message_id"),
    contentSha256: text("content_sha256").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("received_emails_org_environment_content_sha256_unique").on(
      table.orgId,
      table.environment,
      table.contentSha256,
    ),
    uniqueIndex("received_emails_org_environment_rfc822_message_id_unique")
      .on(table.orgId, table.environment, table.rfc822MessageId)
      .where(sql`${table.rfc822MessageId} is not null`),
    index("received_emails_org_id_created_at_id_idx").on(
      table.orgId,
      table.createdAt,
      table.id,
    ),
    check(
      "received_emails_environment_check",
      sql`${table.environment} in ('live', 'test')`,
    ),
    check(
      "received_emails_to_array_check",
      sql`json_type(${table.to}) = 'array'`,
    ),
    check(
      "received_emails_cc_array_check",
      sql`json_type(${table.cc}) = 'array'`,
    ),
    check(
      "received_emails_bcc_array_check",
      sql`json_type(${table.bcc}) = 'array'`,
    ),
    check(
      "received_emails_body_check",
      sql`${table.html} is not null or ${table.textBody} is not null`,
    ),
    check(
      "received_emails_content_sha256_check",
      sql`length(${table.contentSha256}) = 64 and ${table.contentSha256} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "received_emails_rfc822_message_id_check",
      sql`${table.rfc822MessageId} is null or (length(${table.rfc822MessageId}) between 3 and 998 and not (${table.rfc822MessageId} glob '*[' || char(1) || '-' || char(31) || char(127) || ']*'))`,
    ),
  ],
);

export const receivedEmailAttachments = sqliteTable(
  "received_email_attachments",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    receivedEmailId: uuid("received_email_id")
      .notNull()
      .references(() => receivedEmails.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    contentId: text("content_id"),
    byteSize: integer("byte_size").notNull(),
    contentSha256: text("content_sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    uniqueIndex("received_email_attachments_storage_key_unique").on(
      table.storageKey,
    ),
    uniqueIndex("received_email_attachments_email_id_position_unique").on(
      table.receivedEmailId,
      table.position,
    ),
    index("received_email_attachments_email_id_idx").on(table.receivedEmailId),
    check(
      "received_email_attachments_position_check",
      sql`${table.position} between 0 and 99`,
    ),
    check(
      "received_email_attachments_byte_size_check",
      sql`${table.byteSize} between 1 and 10485760`,
    ),
    check(
      "received_email_attachments_content_sha256_check",
      sql`length(${table.contentSha256}) = 64 and ${table.contentSha256} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "received_email_attachments_filename_length_check",
      sql`length(${table.filename}) between 1 and 255`,
    ),
    check(
      "received_email_attachments_content_type_check",
      sql`${table.contentType} glob '?*/?*' and ${table.contentType} not glob '*[^A-Za-z0-9!#$&^_.+/-]*' and ${table.contentType} not glob '*/*/*'`,
    ),
    check(
      "received_email_attachments_content_id_check",
      // Match the locale-independent legacy storage contract, not the stricter
      // outbound input policy: inbound CIDs can contain ';' and non-ASCII space.
      sql`${table.contentId} is null or (length(${table.contentId}) between 1 and 256 and not (${table.contentId} glob '*[ <>,' || char(9) || char(10) || char(11) || char(12) || char(13) || ']*'))`,
    ),
  ],
);

export const customEvents = sqliteTable(
  "custom_events",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    schema: json("schema")
      .$type<Record<string, "string" | "number" | "boolean" | "date"> | null>()
      .default(sql`'null'`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("custom_events_org_id_name_unique").on(
      table.orgId,
      sql`lower(${table.name})`,
    ),
    index("custom_events_org_id_created_at_idx").on(
      table.orgId,
      table.createdAt,
    ),
    check(
      "custom_events_name_check",
      sql`length(trim(${table.name})) between 1 and 120 and ${table.name} not like 'resend:%'`,
    ),
  ],
);

export const customEventOccurrences = sqliteTable(
  "custom_event_occurrences",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").references(() => customEvents.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    contactEmail: text("contact_email"),
    payload: json("payload")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    index("custom_event_occurrences_org_id_name_created_at_idx").on(
      table.orgId,
      table.name,
      table.createdAt,
    ),
    check(
      "custom_event_occurrences_payload_object_check",
      sql`json_type(${table.payload}) = 'object'`,
    ),
  ],
);

export const automations = sqliteTable(
  "automations",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: text("status").default("disabled").notNull(),
    triggerEvent: text("trigger_event").notNull(),
    steps: json("steps").$type<unknown[]>().default(sql`'[]'`).notNull(),
    connections: json("connections").$type<unknown[]>().default(sql`'[]'`).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("automations_org_id_created_at_idx").on(table.orgId, table.createdAt),
    index("automations_org_id_trigger_event_idx").on(
      table.orgId,
      table.triggerEvent,
    ),
    check(
      "automations_name_length_check",
      sql`length(trim(${table.name})) between 1 and 120`,
    ),
    check(
      "automations_status_check",
      sql`${table.status} in ('enabled', 'disabled')`,
    ),
    check(
      "automations_steps_array_check",
      sql`json_type(${table.steps}) = 'array'`,
    ),
  ],
);

export const automationRuns = sqliteTable(
  "automation_runs",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    automationId: uuid("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    occurrenceId: uuid("occurrence_id").references(
      () => customEventOccurrences.id,
      { onDelete: "set null" },
    ),
    status: text("status").default("completed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("automation_runs_automation_id_created_at_idx").on(
      table.automationId,
      table.createdAt,
    ),
    check(
      "automation_runs_status_check",
      sql`${table.status} in ('completed', 'failed')`,
    ),
  ],
);

export const requestLogs = sqliteTable(
  "request_logs",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id").references(() => orgs.id, { onDelete: "cascade" }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    environment: text("environment"),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    durationMs: integer("duration_ms").notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
  },
  (table) => [
    index("request_logs_org_id_created_at_idx").on(table.orgId, table.createdAt),
    check(
      "request_logs_method_check",
      sql`${table.method} in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')`,
    ),
    check(
      "request_logs_path_length_check",
      sql`length(${table.path}) between 1 and 2048`,
    ),
  ],
);

export const webhookDeliveries = sqliteTable(  "webhook_deliveries",
  {
    id: uuid("id").$defaultFn(() => crypto.randomUUID()).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    eventId: uuid("event_id").references(() => events.id, {
      onDelete: "cascade",
    }),
    receivedEmailId: uuid("received_email_id").references(
      () => receivedEmails.id,
      { onDelete: "cascade" },
    ),
    url: text("url").notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    body: text("body").notNull(),
    status: text("status")
      .$type<WebhookDeliveryStatus>()
      .default("queued")
      .notNull(),
    attemptCount: integer("attempt_count").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    workerId: text("worker_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    responseStatus: integer("response_status"),
    lastErrorCode: text("last_error_code"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(nowMs)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_event_endpoint_unique")
      .on(table.eventId, table.endpointId)
      .where(sql`${table.eventId} is not null`),
    uniqueIndex("webhook_deliveries_received_email_endpoint_unique")
      .on(table.receivedEmailId, table.endpointId)
      .where(sql`${table.receivedEmailId} is not null`),
    index("webhook_deliveries_org_id_created_at_idx").on(
      table.orgId,
      table.createdAt,
    ),
    index("webhook_deliveries_status_next_attempt_at_created_at_idx").on(
      table.status,
      table.nextAttemptAt,
      table.createdAt,
    ),
    check(
      "webhook_deliveries_source_check",
      sql`(${table.eventId} is not null and ${table.receivedEmailId} is null) or (${table.eventId} is null and ${table.receivedEmailId} is not null)`,
    ),
    check(
      "webhook_deliveries_status_check",
      sql`${table.status} in ('queued', 'sending', 'delivered', 'failed')`,
    ),
    check(
      "webhook_deliveries_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "webhook_deliveries_url_length_check",
      sql`length(${table.url}) between 1 and 2048`,
    ),
    check(
      "webhook_deliveries_body_length_check",
      sql`length(${table.body}) between 2 and 65536`,
    ),
    check(
      "webhook_deliveries_worker_state_check",
      sql`(${table.status} = 'sending' and ${table.attemptCount} > 0 and ${table.lastAttemptAt} is not null and ${table.workerId} is not null and ${table.leaseExpiresAt} is not null) or (${table.status} <> 'sending' and ${table.workerId} is null and ${table.leaseExpiresAt} is null)`,
    ),
    check(
      "webhook_deliveries_delivered_state_check",
      sql`(${table.status} = 'delivered' and ${table.deliveredAt} is not null) or (${table.status} <> 'delivered' and ${table.deliveredAt} is null)`,
    ),
    check(
      "webhook_deliveries_failed_state_check",
      sql`(${table.status} = 'failed' and ${table.failedAt} is not null and ${table.failureReason} is not null) or (${table.status} <> 'failed' and ${table.failedAt} is null)`,
    ),
    check(
      "webhook_deliveries_response_status_check",
      sql`${table.responseStatus} is null or ${table.responseStatus} between 100 and 599`,
    ),
  ],
);

/** Jobs liveness heartbeat (written by the per-minute cron). */
export const jobHeartbeats = sqliteTable("job_heartbeats", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

/** Auth request counts per client and path; see src/lib/auth-rate-limits.ts. */
export const authRateLimits = sqliteTable(
  "auth_rate_limits",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("auth_rate_limits_expires_at_idx").on(table.expiresAt)],
);
