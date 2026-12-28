CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `accounts_user_id_idx` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `api_key_audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`api_key_id` text NOT NULL,
	`action` text NOT NULL,
	`actor_user_id` text,
	`via_api_key_id` text,
	`key_name` text NOT NULL,
	`key_public_id` text NOT NULL,
	`environment` text NOT NULL,
	`scopes` text,
	`expires_at` integer,
	`details` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "api_key_audit_events_action_check" CHECK("api_key_audit_events"."action" in ('created', 'updated', 'revoked', 'deleted'))
);
--> statement-breakpoint
CREATE INDEX `api_key_audit_events_org_created_idx` ON `api_key_audit_events` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `api_key_audit_events_api_key_id_idx` ON `api_key_audit_events` (`api_key_id`);--> statement-breakpoint
CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`key_id` text NOT NULL,
	`key_hash` text NOT NULL,
	`environment` text DEFAULT 'live' NOT NULL,
	`scopes` text,
	`created_by_user_id` text,
	`last_used_at` integer,
	`revoked_at` integer,
	`expires_at` integer,
	`deleted_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "api_keys_environment_check" CHECK("api_keys"."environment" in ('live', 'test'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_id_unique` ON `api_keys` (`key_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_hash_unique` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `api_keys_org_id_idx` ON `api_keys` (`org_id`);--> statement-breakpoint
CREATE TABLE `audiences` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "audiences_name_length_check" CHECK(length(trim("audiences"."name")) between 1 and 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `audiences_org_id_name_unique` ON `audiences` (`org_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `audiences_org_id_created_at_idx` ON `audiences` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `automation_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`automation_id` text NOT NULL,
	`occurrence_id` text,
	`status` text DEFAULT 'completed' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`automation_id`) REFERENCES `automations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`occurrence_id`) REFERENCES `custom_event_occurrences`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "automation_runs_status_check" CHECK("automation_runs"."status" in ('completed', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `automation_runs_automation_id_created_at_idx` ON `automation_runs` (`automation_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `automations` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'disabled' NOT NULL,
	`trigger_event` text NOT NULL,
	`steps` text DEFAULT '[]' NOT NULL,
	`connections` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "automations_name_length_check" CHECK(length(trim("automations"."name")) between 1 and 120),
	CONSTRAINT "automations_status_check" CHECK("automations"."status" in ('enabled', 'disabled')),
	CONSTRAINT "automations_steps_array_check" CHECK(json_type("automations"."steps") = 'array')
);
--> statement-breakpoint
CREATE INDEX `automations_org_id_created_at_idx` ON `automations` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `automations_org_id_trigger_event_idx` ON `automations` (`org_id`,`trigger_event`);--> statement-breakpoint
CREATE TABLE `aws_ses_rate_limit_states` (
	`scope_hash` text PRIMARY KEY NOT NULL,
	`next_available_at` integer NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT "aws_ses_rate_limit_states_scope_hash_check" CHECK(length("aws_ses_rate_limit_states"."scope_hash") = 64 and "aws_ses_rate_limit_states"."scope_hash" not glob '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE TABLE `aws_ses_send_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_hash` text NOT NULL,
	`reservation_key` text NOT NULL,
	`recipient_count` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`scope_hash`) REFERENCES `aws_ses_rate_limit_states`(`scope_hash`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "aws_ses_send_reservations_scope_hash_check" CHECK(length("aws_ses_send_reservations"."scope_hash") = 64 and "aws_ses_send_reservations"."scope_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "aws_ses_send_reservations_reservation_key_check" CHECK(length("aws_ses_send_reservations"."reservation_key") = 64 and "aws_ses_send_reservations"."reservation_key" not glob '*[^0-9a-f]*'),
	CONSTRAINT "aws_ses_send_reservations_recipient_count_check" CHECK("aws_ses_send_reservations"."recipient_count" between 1 and 2500)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `aws_ses_send_reservations_scope_key_unique` ON `aws_ses_send_reservations` (`scope_hash`,`reservation_key`);--> statement-breakpoint
CREATE INDEX `aws_ses_send_reservations_scope_scheduled_at_idx` ON `aws_ses_send_reservations` (`scope_hash`,`scheduled_at`);--> statement-breakpoint
CREATE TABLE `broadcast_recipients` (
	`id` text PRIMARY KEY NOT NULL,
	`broadcast_id` text NOT NULL,
	`contact_id` text,
	`message_id` text,
	`position` integer NOT NULL,
	`email` text NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`failure_code` text,
	`processed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`broadcast_id`) REFERENCES `broadcasts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "broadcast_recipients_position_check" CHECK("broadcast_recipients"."position" >= 0),
	CONSTRAINT "broadcast_recipients_email_check" CHECK(length("broadcast_recipients"."email") between 3 and 254 and lower("broadcast_recipients"."email") = "broadcast_recipients"."email"),
	CONSTRAINT "broadcast_recipients_data_object_check" CHECK(json_type("broadcast_recipients"."data") = 'object'),
	CONSTRAINT "broadcast_recipients_status_check" CHECK("broadcast_recipients"."status" in ('pending', 'processing', 'queued', 'suppressed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `broadcast_recipients_broadcast_id_position_unique` ON `broadcast_recipients` (`broadcast_id`,`position`);--> statement-breakpoint
CREATE UNIQUE INDEX `broadcast_recipients_broadcast_id_email_unique` ON `broadcast_recipients` (`broadcast_id`,`email`);--> statement-breakpoint
CREATE INDEX `broadcast_recipients_broadcast_id_status_position_idx` ON `broadcast_recipients` (`broadcast_id`,`status`,`position`);--> statement-breakpoint
CREATE INDEX `broadcast_recipients_message_id_idx` ON `broadcast_recipients` (`message_id`);--> statement-breakpoint
CREATE INDEX `broadcast_recipients_contact_id_idx` ON `broadcast_recipients` (`contact_id`);--> statement-breakpoint
CREATE TABLE `broadcasts` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`api_key_id` text,
	`created_by_user_id` text,
	`source_audience_id` text,
	`source_template_id` text,
	`name` text NOT NULL,
	`from` text NOT NULL,
	`template_name` text NOT NULL,
	`template_required_variables` text DEFAULT '[]' NOT NULL,
	`template_subject` text NOT NULL,
	`template_html` text,
	`template_text` text,
	`environment` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`scheduled_for` integer,
	`paused_at` integer,
	`completed_at` integer,
	`cancelled_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_audience_id`) REFERENCES `audiences`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_template_id`) REFERENCES `email_templates`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "broadcasts_name_length_check" CHECK(length(trim("broadcasts"."name")) between 1 and 120),
	CONSTRAINT "broadcasts_from_length_check" CHECK(length("broadcasts"."from") between 3 and 320),
	CONSTRAINT "broadcasts_status_check" CHECK("broadcasts"."status" in ('scheduled', 'running', 'paused', 'completed', 'cancelled')),
	CONSTRAINT "broadcasts_scheduled_for_check" CHECK("broadcasts"."status" <> 'scheduled' or "broadcasts"."scheduled_for" is not null),
	CONSTRAINT "broadcasts_environment_check" CHECK("broadcasts"."environment" in ('live', 'test')),
	CONSTRAINT "broadcasts_template_required_variables_array_check" CHECK(json_type("broadcasts"."template_required_variables") = 'array'),
	CONSTRAINT "broadcasts_template_body_check" CHECK("broadcasts"."template_html" is not null or "broadcasts"."template_text" is not null)
);
--> statement-breakpoint
CREATE INDEX `broadcasts_org_id_created_at_idx` ON `broadcasts` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `broadcasts_status_created_at_idx` ON `broadcasts` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `broadcasts_status_scheduled_for_idx` ON `broadcasts` (`status`,`scheduled_for`);--> statement-breakpoint
CREATE TABLE `contact_imports` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`status` text DEFAULT 'completed' NOT NULL,
	`file_name` text,
	`total_rows` integer DEFAULT 0 NOT NULL,
	`created_rows` integer DEFAULT 0 NOT NULL,
	`updated_rows` integer DEFAULT 0 NOT NULL,
	`skipped_rows` integer DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contact_imports_status_check" CHECK("contact_imports"."status" in ('queued', 'in_progress', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `contact_imports_org_id_created_at_idx` ON `contact_imports` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `contact_properties` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`key` text NOT NULL,
	`type` text NOT NULL,
	`fallback_value` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contact_properties_key_check" CHECK(length("contact_properties"."key") between 1 and 50 and "contact_properties"."key" not glob '*[^A-Za-z0-9_]*'),
	CONSTRAINT "contact_properties_type_check" CHECK("contact_properties"."type" in ('string', 'number'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contact_properties_org_id_key_unique` ON `contact_properties` (`org_id`,lower("key"));--> statement-breakpoint
CREATE INDEX `contact_properties_org_id_idx` ON `contact_properties` (`org_id`);--> statement-breakpoint
CREATE TABLE `contact_segments` (
	`contact_id` text NOT NULL,
	`segment_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`segment_id`) REFERENCES `segments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contact_segments_contact_id_segment_id_unique` ON `contact_segments` (`contact_id`,`segment_id`);--> statement-breakpoint
CREATE INDEX `contact_segments_segment_id_idx` ON `contact_segments` (`segment_id`);--> statement-breakpoint
CREATE TABLE `contact_topics` (
	`contact_id` text NOT NULL,
	`topic_id` text NOT NULL,
	`subscription` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`topic_id`) REFERENCES `topics`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contact_topics_subscription_check" CHECK("contact_topics"."subscription" in ('opt_in', 'opt_out'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contact_topics_contact_id_topic_id_unique` ON `contact_topics` (`contact_id`,`topic_id`);--> statement-breakpoint
CREATE INDEX `contact_topics_topic_id_idx` ON `contact_topics` (`topic_id`);--> statement-breakpoint
CREATE TABLE `contacts` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`audience_id` text,
	`email` text NOT NULL,
	`name` text,
	`first_name` text,
	`last_name` text,
	`properties` text DEFAULT '{}' NOT NULL,
	`unsubscribed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`audience_id`) REFERENCES `audiences`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contacts_email_check" CHECK(length("contacts"."email") between 3 and 254 and lower("contacts"."email") = "contacts"."email"),
	CONSTRAINT "contacts_name_length_check" CHECK("contacts"."name" is null or length(trim("contacts"."name")) between 1 and 200),
	CONSTRAINT "contacts_first_name_length_check" CHECK("contacts"."first_name" is null or length(trim("contacts"."first_name")) between 1 and 200),
	CONSTRAINT "contacts_last_name_length_check" CHECK("contacts"."last_name" is null or length(trim("contacts"."last_name")) between 1 and 200),
	CONSTRAINT "contacts_properties_object_check" CHECK(json_type("contacts"."properties") = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contacts_audience_id_email_unique` ON `contacts` (`audience_id`,`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `contacts_org_id_email_unique` ON `contacts` (`org_id`,lower("email")) WHERE "contacts"."audience_id" is null;--> statement-breakpoint
CREATE INDEX `contacts_org_id_idx` ON `contacts` (`org_id`);--> statement-breakpoint
CREATE INDEX `contacts_audience_id_created_at_idx` ON `contacts` (`audience_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `custom_event_occurrences` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`event_id` text,
	`name` text NOT NULL,
	`contact_email` text,
	`payload` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `custom_events`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "custom_event_occurrences_payload_object_check" CHECK(json_type("custom_event_occurrences"."payload") = 'object')
);
--> statement-breakpoint
CREATE INDEX `custom_event_occurrences_org_id_name_created_at_idx` ON `custom_event_occurrences` (`org_id`,`name`,`created_at`);--> statement-breakpoint
CREATE TABLE `custom_events` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`schema` text DEFAULT 'null',
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "custom_events_name_check" CHECK(length(trim("custom_events"."name")) between 1 and 120 and "custom_events"."name" not like 'resend:%')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `custom_events_org_id_name_unique` ON `custom_events` (`org_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `custom_events_org_id_created_at_idx` ON `custom_events` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `domain_dkim_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`domain_id` text NOT NULL,
	`selector` text NOT NULL,
	`public_key` text NOT NULL,
	`encrypted_private_key` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`dns_status` text DEFAULT 'unchecked' NOT NULL,
	`last_checked_at` integer,
	`activated_at` integer,
	`retired_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "domain_dkim_keys_status_check" CHECK("domain_dkim_keys"."status" in ('pending', 'active', 'retiring', 'retired')),
	CONSTRAINT "domain_dkim_keys_dns_status_check" CHECK("domain_dkim_keys"."dns_status" in ('unchecked', 'matched', 'missing', 'error', 'pending')),
	CONSTRAINT "domain_dkim_keys_private_key_state_check" CHECK(("domain_dkim_keys"."status" = 'retired' and "domain_dkim_keys"."encrypted_private_key" is null) or ("domain_dkim_keys"."status" <> 'retired' and "domain_dkim_keys"."encrypted_private_key" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domain_dkim_keys_domain_id_selector_unique` ON `domain_dkim_keys` (`domain_id`,`selector`);--> statement-breakpoint
CREATE UNIQUE INDEX `domain_dkim_keys_domain_id_active_unique` ON `domain_dkim_keys` (`domain_id`) WHERE "domain_dkim_keys"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX `domain_dkim_keys_domain_id_pending_unique` ON `domain_dkim_keys` (`domain_id`) WHERE "domain_dkim_keys"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `domain_dkim_keys_domain_id_retiring_unique` ON `domain_dkim_keys` (`domain_id`) WHERE "domain_dkim_keys"."status" = 'retiring';--> statement-breakpoint
CREATE INDEX `domain_dkim_keys_domain_id_idx` ON `domain_dkim_keys` (`domain_id`);--> statement-breakpoint
CREATE TABLE `domains` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`outbound_provider` text,
	`click_tracking_enabled` integer DEFAULT false NOT NULL,
	`click_tracking_subdomain` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`verification_token` text NOT NULL,
	`dns_checks` text,
	`last_checked_at` integer,
	`verified_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "domains_status_check" CHECK("domains"."status" in ('pending', 'verified')),
	CONSTRAINT "domains_outbound_provider_check" CHECK("domains"."outbound_provider" is null or "domains"."outbound_provider" in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domains_org_id_name_unique` ON `domains` (`org_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `domains_verification_token_unique` ON `domains` (`verification_token`);--> statement-breakpoint
CREATE INDEX `domains_name_idx` ON `domains` (`name`);--> statement-breakpoint
CREATE TABLE `email_suppressions` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`email` text NOT NULL,
	`reason` text DEFAULT 'manual' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "email_suppressions_email_check" CHECK(length("email_suppressions"."email") between 3 and 254 and lower("email_suppressions"."email") = "email_suppressions"."email"),
	CONSTRAINT "email_suppressions_reason_check" CHECK("email_suppressions"."reason" in ('manual', 'unsubscribed', 'bounced', 'complained'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_suppressions_org_id_email_unique` ON `email_suppressions` (`org_id`,`email`);--> statement-breakpoint
CREATE INDEX `email_suppressions_org_id_idx` ON `email_suppressions` (`org_id`);--> statement-breakpoint
CREATE TABLE `email_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`required_variables` text DEFAULT '[]' NOT NULL,
	`subject` text NOT NULL,
	`html` text,
	`text` text,
	`react` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`published_version` integer,
	`published_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "email_templates_name_length_check" CHECK(length(trim("email_templates"."name")) between 1 and 120),
	CONSTRAINT "email_templates_required_variables_array_check" CHECK(json_type("email_templates"."required_variables") = 'array'),
	CONSTRAINT "email_templates_subject_length_check" CHECK(length(trim("email_templates"."subject")) between 1 and 998 and instr("email_templates"."subject", char(13)) = 0 and instr("email_templates"."subject", char(10)) = 0),
	CONSTRAINT "email_templates_html_length_check" CHECK("email_templates"."html" is null or length("email_templates"."html") between 1 and 2097152),
	CONSTRAINT "email_templates_text_length_check" CHECK("email_templates"."text" is null or length("email_templates"."text") between 1 and 2097152),
	CONSTRAINT "email_templates_body_check" CHECK("email_templates"."html" is not null or "email_templates"."text" is not null),
	CONSTRAINT "email_templates_status_check" CHECK("email_templates"."status" in ('draft', 'published')),
	CONSTRAINT "email_templates_version_check" CHECK("email_templates"."version" >= 1),
	CONSTRAINT "email_templates_published_state_check" CHECK(("email_templates"."status" = 'published' and "email_templates"."published_version" is not null and "email_templates"."published_at" is not null and "email_templates"."published_version" between 1 and "email_templates"."version") or ("email_templates"."status" <> 'published' and "email_templates"."published_version" is null and "email_templates"."published_at" is null)),
	CONSTRAINT "email_templates_react_length_check" CHECK("email_templates"."react" is null or length("email_templates"."react") between 1 and 524288)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_templates_org_id_name_unique` ON `email_templates` (`org_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `email_templates_org_id_idx` ON `email_templates` (`org_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`message_id` text NOT NULL,
	`type` text NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "events_type_check" CHECK("events"."type" in ('queued', 'delivered', 'deferred', 'bounced', 'complained', 'opened', 'clicked', 'scheduled', 'cancelled')),
	CONSTRAINT "events_data_object_check" CHECK(json_type("events"."data") = 'object')
);
--> statement-breakpoint
CREATE INDEX `events_message_id_created_at_sequence_idx` ON `events` (`message_id`,`created_at`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `events_message_id_opened_unique` ON `events` (`message_id`) WHERE "events"."type" = 'opened';--> statement-breakpoint
CREATE UNIQUE INDEX `events_message_id_clicked_unique` ON `events` (`message_id`) WHERE "events"."type" = 'clicked';--> statement-breakpoint
CREATE TABLE `feedback_ingestions` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`message_id` text NOT NULL,
	`event_id` text NOT NULL,
	`report_sha256` text NOT NULL,
	`recipient` text NOT NULL,
	`classification` text NOT NULL,
	`status` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "feedback_ingestions_report_sha256_check" CHECK(length("feedback_ingestions"."report_sha256") = 64 and "feedback_ingestions"."report_sha256" not glob '*[^0-9a-f]*'),
	CONSTRAINT "feedback_ingestions_recipient_check" CHECK(length("feedback_ingestions"."recipient") between 3 and 254 and lower("feedback_ingestions"."recipient") = "feedback_ingestions"."recipient"),
	CONSTRAINT "feedback_ingestions_classification_check" CHECK("feedback_ingestions"."classification" in ('hard_bounce', 'soft_bounce', 'complaint')),
	CONSTRAINT "feedback_ingestions_status_check" CHECK("feedback_ingestions"."status" is null or ("feedback_ingestions"."status" glob '[245].[0-9]*.[0-9]*' and "feedback_ingestions"."status" not glob '*[^0-9.]*' and length("feedback_ingestions"."status") between 5 and 9))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `feedback_ingestions_event_id_unique` ON `feedback_ingestions` (`event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `feedback_ingestions_report_recipient_unique` ON `feedback_ingestions` (`report_sha256`,`message_id`,`recipient`,`classification`);--> statement-breakpoint
CREATE INDEX `feedback_ingestions_org_id_created_at_idx` ON `feedback_ingestions` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `feedback_ingestions_message_id_created_at_idx` ON `feedback_ingestions` (`message_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `job_heartbeats` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `message_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`position` integer NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`content_id` text,
	`byte_size` integer NOT NULL,
	`content_sha256` text NOT NULL,
	`storage_key` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "message_attachments_position_check" CHECK("message_attachments"."position" between 0 and 99),
	CONSTRAINT "message_attachments_byte_size_check" CHECK("message_attachments"."byte_size" between 1 and 10485760),
	CONSTRAINT "message_attachments_content_sha256_check" CHECK(length("message_attachments"."content_sha256") = 64 and "message_attachments"."content_sha256" not glob '*[^0-9a-f]*'),
	CONSTRAINT "message_attachments_filename_length_check" CHECK(length("message_attachments"."filename") between 1 and 255),
	CONSTRAINT "message_attachments_content_type_check" CHECK("message_attachments"."content_type" glob '?*/?*' and "message_attachments"."content_type" not glob '*[^A-Za-z0-9!#$&^_.+/-]*' and "message_attachments"."content_type" not glob '*/*/*'),
	CONSTRAINT "message_attachments_content_id_check" CHECK("message_attachments"."content_id" is null or (length("message_attachments"."content_id") between 1 and 256 and not ("message_attachments"."content_id" glob '*[ <>,' || char(9) || char(10) || char(11) || char(12) || char(13) || ']*')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_attachments_storage_key_unique` ON `message_attachments` (`storage_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_attachments_message_id_position_unique` ON `message_attachments` (`message_id`,`position`);--> statement-breakpoint
CREATE INDEX `message_attachments_message_id_idx` ON `message_attachments` (`message_id`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`domain_id` text,
	`api_key_id` text,
	`from` text NOT NULL,
	`to` text NOT NULL,
	`cc` text DEFAULT '[]' NOT NULL,
	`bcc` text DEFAULT '[]' NOT NULL,
	`headers` text DEFAULT '{}' NOT NULL,
	`reply_to` text DEFAULT '[]' NOT NULL,
	`subject` text NOT NULL,
	`html` text,
	`text` text,
	`tags` text DEFAULT '[]' NOT NULL,
	`environment` text DEFAULT 'test' NOT NULL,
	`delivery_mode` text DEFAULT 'test-sink' NOT NULL,
	`outbound_provider` text DEFAULT 'test-sink' NOT NULL,
	`provider_message_id` text,
	`open_tracking_enabled` integer DEFAULT false NOT NULL,
	`click_tracking_enabled` integer DEFAULT false NOT NULL,
	`idempotency_key` text,
	`request_hash` text,
	`scheduled_at` integer,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_attempt_at` integer,
	`worker_id` text,
	`lease_expires_at` integer,
	`sent_at` integer,
	`failed_at` integer,
	`cancelled_at` integer,
	`last_error_code` text,
	`failure_reason` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "messages_status_check" CHECK("messages"."status" in ('queued', 'sending', 'sent', 'failed', 'cancelled')),
	CONSTRAINT "messages_environment_check" CHECK("messages"."environment" in ('live', 'test')),
	CONSTRAINT "messages_delivery_mode_check" CHECK("messages"."delivery_mode" in ('live', 'test-sink')),
	CONSTRAINT "messages_outbound_provider_check" CHECK("messages"."outbound_provider" in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email', 'test-sink')),
	CONSTRAINT "messages_provider_mode_check" CHECK(("messages"."delivery_mode" = 'test-sink' and "messages"."outbound_provider" = 'test-sink') or ("messages"."delivery_mode" = 'live' and "messages"."outbound_provider" <> 'test-sink')),
	CONSTRAINT "messages_to_array_check" CHECK(json_type("messages"."to") = 'array'),
	CONSTRAINT "messages_cc_array_check" CHECK(json_type("messages"."cc") = 'array'),
	CONSTRAINT "messages_bcc_array_check" CHECK(json_type("messages"."bcc") = 'array'),
	CONSTRAINT "messages_headers_object_check" CHECK(json_type("messages"."headers") = 'object'),
	CONSTRAINT "messages_reply_to_array_check" CHECK(json_type("messages"."reply_to") = 'array'),
	CONSTRAINT "messages_tags_array_check" CHECK(json_type("messages"."tags") = 'array'),
	CONSTRAINT "messages_body_check" CHECK("messages"."html" is not null or "messages"."text" is not null),
	CONSTRAINT "messages_idempotency_state_check" CHECK(("messages"."idempotency_key" is null and "messages"."request_hash" is null) or ("messages"."idempotency_key" is not null and length("messages"."request_hash") = 64 and "messages"."request_hash" not glob '*[^0-9a-f]*')),
	CONSTRAINT "messages_idempotency_key_length_check" CHECK("messages"."idempotency_key" is null or length("messages"."idempotency_key") between 1 and 256),
	CONSTRAINT "messages_attempt_count_check" CHECK("messages"."attempt_count" >= 0),
	CONSTRAINT "messages_worker_id_check" CHECK("messages"."worker_id" is null or (length("messages"."worker_id") between 1 and 128 and not ("messages"."worker_id" glob '*[' || char(1) || '-' || char(31) || char(127) || ']*'))),
	CONSTRAINT "messages_last_error_code_check" CHECK("messages"."last_error_code" is null or length("messages"."last_error_code") between 1 and 128 and "messages"."last_error_code" glob '[a-z0-9]*' and "messages"."last_error_code" not glob '*[^a-z0-9_:-]*'),
	CONSTRAINT "messages_failure_reason_check" CHECK("messages"."failure_reason" is null or length("messages"."failure_reason") between 1 and 1000),
	CONSTRAINT "messages_worker_lease_state_check" CHECK(("messages"."status" = 'sending' and "messages"."attempt_count" > 0 and "messages"."last_attempt_at" is not null and "messages"."worker_id" is not null and "messages"."lease_expires_at" is not null) or ("messages"."status" <> 'sending' and "messages"."worker_id" is null and "messages"."lease_expires_at" is null)),
	CONSTRAINT "messages_sent_state_check" CHECK(("messages"."status" = 'sent' and "messages"."sent_at" is not null) or ("messages"."status" <> 'sent' and "messages"."sent_at" is null)),
	CONSTRAINT "messages_failed_state_check" CHECK(("messages"."status" = 'failed' and "messages"."failed_at" is not null and "messages"."failure_reason" is not null) or ("messages"."status" <> 'failed' and "messages"."failed_at" is null)),
	CONSTRAINT "messages_cancelled_state_check" CHECK(("messages"."status" = 'cancelled' and "messages"."cancelled_at" is not null and "messages"."sent_at" is null and "messages"."failed_at" is null) or ("messages"."status" <> 'cancelled' and "messages"."cancelled_at" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_api_key_id_idempotency_key_unique` ON `messages` (`api_key_id`,`idempotency_key`) WHERE "messages"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX `messages_org_id_idx` ON `messages` (`org_id`);--> statement-breakpoint
CREATE INDEX `messages_org_id_created_at_id_idx` ON `messages` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `messages_org_id_status_created_at_id_idx` ON `messages` (`org_id`,`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `messages_org_id_domain_id_created_at_id_idx` ON `messages` (`org_id`,`domain_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `messages_domain_id_idx` ON `messages` (`domain_id`);--> statement-breakpoint
CREATE INDEX `messages_created_at_idx` ON `messages` (`created_at`);--> statement-breakpoint
CREATE INDEX `messages_status_created_at_idx` ON `messages` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `messages_status_next_attempt_at_created_at_idx` ON `messages` (`status`,`next_attempt_at`,`created_at`);--> statement-breakpoint
CREATE TABLE `org_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`email` text NOT NULL,
	`token_hash` text,
	`role` text DEFAULT 'member' NOT NULL,
	`invited_by_user_id` text,
	`accepted_by_user_id` text,
	`accepted_at` integer,
	`revoked_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invited_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`accepted_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "org_invites_token_hash_check" CHECK("org_invites"."token_hash" is null or length("org_invites"."token_hash") = 64 and "org_invites"."token_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "org_invites_role_check" CHECK("org_invites"."role" in ('admin', 'agency', 'member'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `org_invites_org_id_email_unique` ON `org_invites` (`org_id`,`email`);--> statement-breakpoint
CREATE INDEX `org_invites_org_id_idx` ON `org_invites` (`org_id`);--> statement-breakpoint
CREATE INDEX `org_invites_email_idx` ON `org_invites` (`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `org_invites_token_hash_unique` ON `org_invites` (`token_hash`);--> statement-breakpoint
CREATE TABLE `org_members` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "org_members_role_check" CHECK("org_members"."role" in ('owner', 'admin', 'agency', 'member'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `org_members_org_id_user_id_unique` ON `org_members` (`org_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `org_members_org_id_idx` ON `org_members` (`org_id`);--> statement-breakpoint
CREATE INDEX `org_members_user_id_idx` ON `org_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `orgs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`live_rate_limit_per_minute` integer,
	`outbound_provider` text DEFAULT 'smtp' NOT NULL,
	`open_tracking_enabled` integer DEFAULT false NOT NULL,
	`test_rate_limit_per_minute` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT "orgs_live_rate_limit_check" CHECK("orgs"."live_rate_limit_per_minute" is null or "orgs"."live_rate_limit_per_minute" between 1 and 1000000),
	CONSTRAINT "orgs_outbound_provider_check" CHECK("orgs"."outbound_provider" in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email')),
	CONSTRAINT "orgs_test_rate_limit_check" CHECK("orgs"."test_rate_limit_per_minute" is null or "orgs"."test_rate_limit_per_minute" between 1 and 1000000),
	CONSTRAINT "orgs_rate_limit_order_check" CHECK("orgs"."live_rate_limit_per_minute" is null or "orgs"."test_rate_limit_per_minute" is null or "orgs"."test_rate_limit_per_minute" > "orgs"."live_rate_limit_per_minute")
);
--> statement-breakpoint
CREATE TABLE `passkeys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text,
	`public_key` text NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`counter` integer NOT NULL,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`transports` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`aaguid` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "passkeys_counter_check" CHECK("passkeys"."counter" >= 0)
);
--> statement-breakpoint
CREATE INDEX `passkeys_user_id_idx` ON `passkeys` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `passkeys_credential_id_unique` ON `passkeys` (`credential_id`);--> statement-breakpoint
CREATE TABLE `provider_event_ingestions` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`message_id` text NOT NULL,
	`event_id` text NOT NULL,
	`provider` text NOT NULL,
	`provider_event_id` text NOT NULL,
	`payload_sha256` text NOT NULL,
	`suppression_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "provider_event_ingestions_provider_check" CHECK("provider_event_ingestions"."provider" in ('smtp', 'cloudflare-email', 'aws-ses', 'azure-email')),
	CONSTRAINT "provider_event_ingestions_provider_event_id_check" CHECK(length("provider_event_ingestions"."provider_event_id") between 1 and 1000 and not ("provider_event_ingestions"."provider_event_id" glob '*[' || char(1) || '-' || char(31) || char(127) || ']*')),
	CONSTRAINT "provider_event_ingestions_payload_sha256_check" CHECK(length("provider_event_ingestions"."payload_sha256") = 64 and "provider_event_ingestions"."payload_sha256" not glob '*[^0-9a-f]*'),
	CONSTRAINT "provider_event_ingestions_suppression_count_check" CHECK("provider_event_ingestions"."suppression_count" between 0 and 50)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_event_ingestions_event_id_unique` ON `provider_event_ingestions` (`event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `provider_event_ingestions_provider_event_unique` ON `provider_event_ingestions` (`org_id`,`provider`,`provider_event_id`);--> statement-breakpoint
CREATE INDEX `provider_event_ingestions_message_created_at_idx` ON `provider_event_ingestions` (`message_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `received_email_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`received_email_id` text NOT NULL,
	`position` integer NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`content_id` text,
	`byte_size` integer NOT NULL,
	`content_sha256` text NOT NULL,
	`storage_key` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`received_email_id`) REFERENCES `received_emails`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "received_email_attachments_position_check" CHECK("received_email_attachments"."position" between 0 and 99),
	CONSTRAINT "received_email_attachments_byte_size_check" CHECK("received_email_attachments"."byte_size" between 1 and 10485760),
	CONSTRAINT "received_email_attachments_content_sha256_check" CHECK(length("received_email_attachments"."content_sha256") = 64 and "received_email_attachments"."content_sha256" not glob '*[^0-9a-f]*'),
	CONSTRAINT "received_email_attachments_filename_length_check" CHECK(length("received_email_attachments"."filename") between 1 and 255),
	CONSTRAINT "received_email_attachments_content_type_check" CHECK("received_email_attachments"."content_type" glob '?*/?*' and "received_email_attachments"."content_type" not glob '*[^A-Za-z0-9!#$&^_.+/-]*' and "received_email_attachments"."content_type" not glob '*/*/*'),
	CONSTRAINT "received_email_attachments_content_id_check" CHECK("received_email_attachments"."content_id" is null or (length("received_email_attachments"."content_id") between 1 and 256 and not ("received_email_attachments"."content_id" glob '*[ <>,' || char(9) || char(10) || char(11) || char(12) || char(13) || ']*')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `received_email_attachments_storage_key_unique` ON `received_email_attachments` (`storage_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `received_email_attachments_email_id_position_unique` ON `received_email_attachments` (`received_email_id`,`position`);--> statement-breakpoint
CREATE INDEX `received_email_attachments_email_id_idx` ON `received_email_attachments` (`received_email_id`);--> statement-breakpoint
CREATE TABLE `received_emails` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`api_key_id` text,
	`domain_id` text,
	`environment` text DEFAULT 'test' NOT NULL,
	`from` text NOT NULL,
	`to` text NOT NULL,
	`cc` text DEFAULT '[]' NOT NULL,
	`bcc` text DEFAULT '[]' NOT NULL,
	`subject` text NOT NULL,
	`html` text,
	`text` text,
	`rfc822_message_id` text,
	`content_sha256` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "received_emails_environment_check" CHECK("received_emails"."environment" in ('live', 'test')),
	CONSTRAINT "received_emails_to_array_check" CHECK(json_type("received_emails"."to") = 'array'),
	CONSTRAINT "received_emails_cc_array_check" CHECK(json_type("received_emails"."cc") = 'array'),
	CONSTRAINT "received_emails_bcc_array_check" CHECK(json_type("received_emails"."bcc") = 'array'),
	CONSTRAINT "received_emails_body_check" CHECK("received_emails"."html" is not null or "received_emails"."text" is not null),
	CONSTRAINT "received_emails_content_sha256_check" CHECK(length("received_emails"."content_sha256") = 64 and "received_emails"."content_sha256" not glob '*[^0-9a-f]*'),
	CONSTRAINT "received_emails_rfc822_message_id_check" CHECK("received_emails"."rfc822_message_id" is null or (length("received_emails"."rfc822_message_id") between 3 and 998 and not ("received_emails"."rfc822_message_id" glob '*[' || char(1) || '-' || char(31) || char(127) || ']*')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `received_emails_org_environment_content_sha256_unique` ON `received_emails` (`org_id`,`environment`,`content_sha256`);--> statement-breakpoint
CREATE UNIQUE INDEX `received_emails_org_environment_rfc822_message_id_unique` ON `received_emails` (`org_id`,`environment`,`rfc822_message_id`) WHERE "received_emails"."rfc822_message_id" is not null;--> statement-breakpoint
CREATE INDEX `received_emails_org_id_created_at_id_idx` ON `received_emails` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `request_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text,
	`api_key_id` text,
	`environment` text,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`status` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`user_agent` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "request_logs_method_check" CHECK("request_logs"."method" in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
	CONSTRAINT "request_logs_path_length_check" CHECK(length("request_logs"."path") between 1 and 2048)
);
--> statement-breakpoint
CREATE INDEX `request_logs_org_id_created_at_idx` ON `request_logs` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `segments` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "segments_name_length_check" CHECK(length(trim("segments"."name")) between 1 and 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `segments_org_id_name_unique` ON `segments` (`org_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `segments_org_id_created_at_idx` ON `segments` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `send_rate_limit_windows` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`environment` text NOT NULL,
	`window_started_at` integer NOT NULL,
	`accepted_count` integer NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "send_rate_limit_windows_environment_check" CHECK("send_rate_limit_windows"."environment" in ('live', 'test')),
	CONSTRAINT "send_rate_limit_windows_accepted_count_check" CHECK("send_rate_limit_windows"."accepted_count" between 1 and 1000000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `send_rate_limit_windows_org_environment_unique` ON `send_rate_limit_windows` (`org_id`,`environment`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token`);--> statement-breakpoint
CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `topics` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`default_subscription` text NOT NULL,
	`description` text,
	`visibility` text DEFAULT 'private' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "topics_name_length_check" CHECK(length(trim("topics"."name")) between 1 and 50),
	CONSTRAINT "topics_default_subscription_check" CHECK("topics"."default_subscription" in ('opt_in', 'opt_out')),
	CONSTRAINT "topics_description_length_check" CHECK("topics"."description" is null or length("topics"."description") between 1 and 200),
	CONSTRAINT "topics_visibility_check" CHECK("topics"."visibility" in ('public', 'private'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `topics_org_id_name_unique` ON `topics` (`org_id`,lower("name"));--> statement-breakpoint
CREATE INDEX `topics_org_id_created_at_idx` ON `topics` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `two_factors` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`secret` text NOT NULL,
	`backup_codes` text NOT NULL,
	`verified` integer DEFAULT true NOT NULL,
	`failed_verification_count` integer DEFAULT 0 NOT NULL,
	`locked_until` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "two_factors_failed_verification_count_check" CHECK("two_factors"."failed_verification_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `two_factors_user_id_unique` ON `two_factors` (`user_id`);--> statement-breakpoint
CREATE INDEX `two_factors_secret_idx` ON `two_factors` (`secret`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`timezone` text DEFAULT 'Australia/Sydney' NOT NULL,
	`two_factor_enabled` integer DEFAULT false NOT NULL,
	`default_org_id` text,
	`active_org_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`default_org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`active_org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_default_org_id_unique` ON `users` (`default_org_id`);--> statement-breakpoint
CREATE INDEX `users_active_org_id_idx` ON `users` (`active_org_id`);--> statement-breakpoint
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verifications_identifier_idx` ON `verifications` (`identifier`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`endpoint_id` text NOT NULL,
	`event_id` text,
	`received_email_id` text,
	`url` text NOT NULL,
	`encrypted_secret` text NOT NULL,
	`body` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_attempt_at` integer,
	`worker_id` text,
	`lease_expires_at` integer,
	`delivered_at` integer,
	`failed_at` integer,
	`response_status` integer,
	`last_error_code` text,
	`failure_reason` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`received_email_id`) REFERENCES `received_emails`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "webhook_deliveries_source_check" CHECK(("webhook_deliveries"."event_id" is not null and "webhook_deliveries"."received_email_id" is null) or ("webhook_deliveries"."event_id" is null and "webhook_deliveries"."received_email_id" is not null)),
	CONSTRAINT "webhook_deliveries_status_check" CHECK("webhook_deliveries"."status" in ('queued', 'sending', 'delivered', 'failed')),
	CONSTRAINT "webhook_deliveries_attempt_count_check" CHECK("webhook_deliveries"."attempt_count" >= 0),
	CONSTRAINT "webhook_deliveries_url_length_check" CHECK(length("webhook_deliveries"."url") between 1 and 2048),
	CONSTRAINT "webhook_deliveries_body_length_check" CHECK(length("webhook_deliveries"."body") between 2 and 65536),
	CONSTRAINT "webhook_deliveries_worker_state_check" CHECK(("webhook_deliveries"."status" = 'sending' and "webhook_deliveries"."attempt_count" > 0 and "webhook_deliveries"."last_attempt_at" is not null and "webhook_deliveries"."worker_id" is not null and "webhook_deliveries"."lease_expires_at" is not null) or ("webhook_deliveries"."status" <> 'sending' and "webhook_deliveries"."worker_id" is null and "webhook_deliveries"."lease_expires_at" is null)),
	CONSTRAINT "webhook_deliveries_delivered_state_check" CHECK(("webhook_deliveries"."status" = 'delivered' and "webhook_deliveries"."delivered_at" is not null) or ("webhook_deliveries"."status" <> 'delivered' and "webhook_deliveries"."delivered_at" is null)),
	CONSTRAINT "webhook_deliveries_failed_state_check" CHECK(("webhook_deliveries"."status" = 'failed' and "webhook_deliveries"."failed_at" is not null and "webhook_deliveries"."failure_reason" is not null) or ("webhook_deliveries"."status" <> 'failed' and "webhook_deliveries"."failed_at" is null)),
	CONSTRAINT "webhook_deliveries_response_status_check" CHECK("webhook_deliveries"."response_status" is null or "webhook_deliveries"."response_status" between 100 and 599)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_event_endpoint_unique` ON `webhook_deliveries` (`event_id`,`endpoint_id`) WHERE "webhook_deliveries"."event_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_received_email_endpoint_unique` ON `webhook_deliveries` (`received_email_id`,`endpoint_id`) WHERE "webhook_deliveries"."received_email_id" is not null;--> statement-breakpoint
CREATE INDEX `webhook_deliveries_org_id_created_at_idx` ON `webhook_deliveries` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_status_next_attempt_at_created_at_idx` ON `webhook_deliveries` (`status`,`next_attempt_at`,`created_at`);--> statement-breakpoint
CREATE TABLE `webhook_endpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`created_by_user_id` text,
	`url` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`encrypted_secret` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "webhook_endpoints_url_length_check" CHECK(length("webhook_endpoints"."url") between 1 and 2048),
	CONSTRAINT "webhook_endpoints_encrypted_secret_length_check" CHECK(length("webhook_endpoints"."encrypted_secret") between 32 and 1024)
);
--> statement-breakpoint
CREATE INDEX `webhook_endpoints_org_id_idx` ON `webhook_endpoints` (`org_id`);