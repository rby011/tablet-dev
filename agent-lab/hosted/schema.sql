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
--> statement-breakpoint
CREATE TABLE `pairs` (
	`owner` text NOT NULL,
	`id` text NOT NULL,
	`mode` text NOT NULL,
	`started` integer NOT NULL,
	`ordinal` integer NOT NULL,
	`first_id` text NOT NULL,
	`second_id` text NOT NULL,
	`experiment` text NOT NULL,
	PRIMARY KEY(`owner`, `id`)
);
