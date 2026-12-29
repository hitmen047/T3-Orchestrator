ALTER TABLE `runs` ADD `instruction_updates` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `task_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `review_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `instructions_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `task_brief_changed` integer DEFAULT false NOT NULL;
