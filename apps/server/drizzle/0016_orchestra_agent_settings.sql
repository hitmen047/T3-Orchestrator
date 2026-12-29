ALTER TABLE `boards` ADD `orchestra_agent_settings` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `orchestra_agent_run` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `orchestra_agent_settings` text;