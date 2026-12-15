CREATE TABLE `daemon_event_cursors` (
	`thread_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`last_seq` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `daemon_event_cursors_thread_sender_idx` ON `daemon_event_cursors` (`thread_id`,`sender_id`);