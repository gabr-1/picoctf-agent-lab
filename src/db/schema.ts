import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull().default(''),
  displayName: text('display_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const userPreferences = pgTable('user_preferences', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  theme: text('theme').notNull().default('dark'),
  compactMode: boolean('compact_mode').notNull().default(false),
  reduceMotion: boolean('reduce_motion').notNull().default(false),
  notifyOnComplete: boolean('notify_on_complete').notNull().default(true),
  autoExpandTechnicalDetails: boolean('auto_expand_technical_details').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Platform A: AI Studio Builder projects (strictly isolated from CTF challenges).
 */
export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    category: text('category').notNull().default('NEW_PROJECT'),
    template: text('template').notNull().default('web'),
    techStack: jsonb('tech_stack').$type<string[]>().notNull().default([]),
    buildStatus: text('build_status').notNull().default('ready'),
    verificationSummary: text('verification_summary').notNull().default(''),
    rootPathLabel: text('root_path_label').notNull().default(''),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('projects_owner_idx').on(table.ownerId)]
);

/**
 * Platform B: CTF Challenge Lab challenges (strictly isolated from Builder projects).
 */
export const challenges = pgTable(
  'challenges',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    category: text('category').notNull(),
    difficulty: text('difficulty').notNull(),
    points: integer('points').notNull().default(0),
    status: text('status').notNull().default('unsolved'),
    source: text('source').notNull().default('Authorized Lab'),
    description: text('description').notNull().default(''),
    notes: text('notes').notNull().default(''),
    flagFormat: text('flag_format').notNull().default('picoCTF{...}'),
    submittedFlag: text('submitted_flag').notNull().default(''),
    instance: jsonb('instance').$type<Record<string, unknown> | null>(),
    instanceDetection: jsonb('instance_detection').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('challenges_owner_idx').on(table.ownerId)]
);

export const challengeFiles = pgTable(
  'challenge_files',
  {
    id: text('id').primaryKey(),
    challengeId: text('challenge_id')
      .references(() => challenges.id, { onDelete: 'cascade' })
      .notNull(),
    originalName: text('original_name').notNull(),
    storedName: text('stored_name').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    mimeType: text('mime_type').notNull().default('application/octet-stream'),
    sha256: text('sha256').notNull(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('challenge_files_challenge_idx').on(table.challengeId)]
);

export const taskHistory = pgTable(
  'task_history',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    mode: text('mode').notNull(),
    platform: text('platform').notNull().default('shared'),
    workspaceId: text('workspace_id'),
    title: text('title').notNull(),
    status: text('status').notNull(),
    cancelled: boolean('cancelled').notNull().default(false),
    publicResult: jsonb('public_result').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('task_history_owner_idx').on(table.ownerId),
    index('task_history_workspace_idx').on(table.workspaceId),
  ]
);

export const solveRuns = pgTable(
  'solve_runs',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    challengeId: text('challenge_id').notNull(),
    status: text('status').notNull(),
    outcome: text('outcome').notNull(),
    cancelled: boolean('cancelled').notNull().default(false),
    publicResult: jsonb('public_result').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('solve_runs_owner_idx').on(table.ownerId),
    index('solve_runs_challenge_idx').on(table.challengeId),
  ]
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    challengeId: text('challenge_id').notNull(),
    status: text('status').notNull(),
    phase: text('phase').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('agent_runs_owner_idx').on(table.ownerId),
    index('agent_runs_challenge_idx').on(table.challengeId),
  ]
);

export const modelUsageEvents = pgTable(
  'model_usage_events',
  {
    eventId: text('event_id').primaryKey(),
    runId: text('run_id').notNull(),
    taskId: text('task_id').notNull(),
    ownerId: text('owner_id').notNull(),
    modelId: text('model_id').notNull(),
    providerId: text('provider_id'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    totalTokens: integer('total_tokens'),
    estimatedPromptTokens: integer('estimated_prompt_tokens').notNull().default(0),
    providerReportedCostUsd: doublePrecision('provider_reported_cost_usd'),
    estimatedCostUsd: doublePrecision('estimated_cost_usd'),
    pricingDocumented: boolean('pricing_documented').notNull().default(false),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    index('model_usage_run_idx').on(table.runId),
    index('model_usage_owner_idx').on(table.ownerId),
  ]
);

export const workspaceMetadata = pgTable(
  'workspace_metadata',
  {
    id: serial('id').primaryKey(),
    platform: text('platform').notNull(),
    metadataType: text('metadata_type').notNull(),
    scopeKey: text('scope_key').notNull(),
    ownerId: text('owner_id'),
    workspaceId: text('workspace_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('workspace_metadata_type_scope_uq').on(table.metadataType, table.scopeKey),
    index('workspace_metadata_workspace_idx').on(table.workspaceId),
  ]
);

export const assistantConversations = pgTable(
  'assistant_conversations',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull().default('local-dev'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('assistant_conv_owner_idx').on(table.ownerId)]
);

export const assistantMessages = pgTable(
  'assistant_messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .references(() => assistantConversations.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    modelLabel: text('model_label'),
    modelId: text('model_id'),
    providerId: text('provider_id'),
    fallbackUsed: boolean('fallback_used'),
    streamed: boolean('streamed'),
    error: text('error'),
    status: text('status'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('assistant_msg_conv_idx').on(table.conversationId)]
);

export const usersRelations = relations(users, ({ one, many }) => ({
  preferences: one(userPreferences, {
    fields: [users.id],
    references: [userPreferences.userId],
  }),
  projects: many(projects),
  challenges: many(challenges),
  tasks: many(taskHistory),
  agentRuns: many(agentRuns),
  assistantConversations: many(assistantConversations),
}));

export const challengesRelations = relations(challenges, ({ one, many }) => ({
  owner: one(users, { fields: [challenges.userId], references: [users.id] }),
  files: many(challengeFiles),
}));

export const challengeFilesRelations = relations(challengeFiles, ({ one }) => ({
  challenge: one(challenges, { fields: [challengeFiles.challengeId], references: [challenges.id] }),
}));

export const assistantConversationsRelations = relations(assistantConversations, ({ one, many }) => ({
  owner: one(users, { fields: [assistantConversations.userId], references: [users.id] }),
  messages: many(assistantMessages),
}));

export const assistantMessagesRelations = relations(assistantMessages, ({ one }) => ({
  conversation: one(assistantConversations, {
    fields: [assistantMessages.conversationId],
    references: [assistantConversations.id],
  }),
}));
