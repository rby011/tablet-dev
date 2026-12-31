CREATE TABLE `connections` (
	`owner` text PRIMARY KEY NOT NULL,
	`sealed` text NOT NULL,
	`expires` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`owner` text NOT NULL,
	`id` text NOT NULL,
	`started` integer NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`ghid` integer,
	`grade` text,
	`record` text,
	PRIMARY KEY(`owner`, `id`)
);
