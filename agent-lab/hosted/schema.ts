import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';

export const connections = sqliteTable('connections', {
  owner: text('owner').primaryKey(),
  sealed: text('sealed').notNull(),
  expires: integer('expires').notNull(),
});

export const runs = sqliteTable('runs', {
  owner: text('owner').notNull(),
  id: text('id').notNull(),
  started: integer('started').notNull(),
  mode: text('mode').notNull(),
  status: text('status').notNull(),
  ghid: integer('ghid'),
  grade: text('grade'),
  record: text('record'),
}, (r) => [primaryKey({columns: [r.owner, r.id]})]);

export const pairs = sqliteTable('pairs', {
  owner: text('owner').notNull(),
  id: text('id').notNull(),
  mode: text('mode').notNull(),
  started: integer('started').notNull(),
  ordinal: integer('ordinal').notNull(),
  firstId: text('first_id').notNull(),
  secondId: text('second_id').notNull(),
  experiment: text('experiment').notNull(),
}, (p) => [primaryKey({columns: [p.owner, p.id]})]);
