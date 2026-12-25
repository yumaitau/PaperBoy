DROP INDEX `contacts_org_id_idx`;--> statement-breakpoint
CREATE INDEX `contacts_org_id_email_id_idx` ON `contacts` (`org_id`,`email`,`id`);--> statement-breakpoint
DROP INDEX `email_suppressions_org_id_idx`;--> statement-breakpoint
CREATE INDEX `email_suppressions_org_id_updated_at_idx` ON `email_suppressions` (`org_id`,`updated_at`);