import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  date,
  doublePrecision,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

/**
 * Postgres `CITEXT` is not a first-class Drizzle type; this wrapper keeps the
 * schema aligned with DATABASE_SCHEMA §2 (case-insensitive email uniqueness).
 */
const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'citext';
  },
});

/** Postgres `BYTEA`; node-postgres round-trips it as a Buffer. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: citext('email').notNull(),
    passwordHash: text('password_hash'),
    status: text('status').notNull().default('active'),
    createdAt: tz('created_at').notNull().defaultNow(),
    updatedAt: tz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    emailUnique: uniqueIndex('users_email_unique').on(table.email),
    statusCheck: check(
      'users_status_check',
      sql`${table.status} in ('active', 'suspended', 'deleted')`,
    ),
  }),
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    lastUsedAt: tz('last_used_at'),
    expiresAt: tz('expires_at'),
    revokedAt: tz('revoked_at'),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    keyHashUnique: uniqueIndex('api_keys_key_hash_unique').on(table.keyHash),
  }),
);

export const workers = pgTable(
  'workers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id),
    devicePublicKey: bytea('device_public_key').notNull(),
    status: text('status').notNull().default('active'),
    clientVersion: text('client_version'),
    protocolVersion: text('protocol_version').notNull(),
    regionCode: text('region_code'),
    lastSeenAt: tz('last_seen_at'),
    createdAt: tz('created_at').notNull().defaultNow(),
    revokedAt: tz('revoked_at'),
  },
  (table) => ({
    statusLastSeenIdx: index('workers_status_last_seen_idx').on(
      table.status,
      table.lastSeenAt,
    ),
    statusCheck: check(
      'workers_status_check',
      sql`${table.status} in ('active', 'inactive', 'draining', 'revoked')`,
    ),
  }),
);

export const hardwareProfiles = pgTable(
  'hardware_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id),
    cpuJson: jsonb('cpu_json').$type<Record<string, unknown>>(),
    gpuJson: jsonb('gpu_json').$type<Record<string, unknown>>(),
    ramTotalMb: bigint('ram_total_mb', { mode: 'number' }),
    ramAvailableMb: bigint('ram_available_mb', { mode: 'number' }),
    backendCapabilities: jsonb('backend_capabilities').$type<
      Record<string, unknown>
    >(),
    benchmarkJson: jsonb('benchmark_json').$type<Record<string, unknown>>(),
    observedAt: tz('observed_at').notNull().defaultNow(),
  },
  (table) => ({
    workerObservedIdx: index('hardware_profiles_worker_observed_idx').on(
      table.workerId,
      table.observedAt.desc(),
    ),
  }),
);

export const workerSessions = pgTable('worker_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  workerId: uuid('worker_id')
    .notNull()
    .references(() => workers.id),
  startedAt: tz('started_at').notNull().defaultNow(),
  endedAt: tz('ended_at'),
  disconnectReason: text('disconnect_reason'),
  clientIpPrefix: inet('client_ip_prefix'),
});

/**
 * Reusable wallet-recovery codes. Only the peppered SHA-256 hash is stored;
 * the `krc_` code is returned once at registration and written to the
 * worker's owner-only data directory by the sidecar.
 */
export const workerRecoveryCodes = pgTable(
  'worker_recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    codePrefix: text('code_prefix').notNull(),
    createdAt: tz('created_at').notNull().defaultNow(),
    lastUsedAt: tz('last_used_at'),
    revokedAt: tz('revoked_at'),
  },
  (table) => ({
    codeHashUnique: uniqueIndex(
      'worker_recovery_codes_code_hash_unique',
    ).on(table.codeHash),
    workerIdx: index('worker_recovery_codes_worker_idx').on(
      table.workerId,
      table.revokedAt,
    ),
  }),
);

/**
 * Single-use public enrollment tokens. Only the peppered SHA-256 hash is
 * stored; the raw `enr_` token is returned once and never persisted. A token
 * is redeemable while `consumed_at` is null and `expires_at` is in the future.
 */
export const workerEnrollTokens = pgTable(
  'worker_enroll_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    createdAt: tz('created_at').notNull().defaultNow(),
    expiresAt: tz('expires_at').notNull(),
    consumedAt: tz('consumed_at'),
    consumedWorkerId: uuid('consumed_worker_id').references(() => workers.id),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex(
      'worker_enroll_tokens_token_hash_unique',
    ).on(table.tokenHash),
    expiryIdx: index('worker_enroll_tokens_expiry_idx').on(table.expiresAt),
  }),
);

export const models = pgTable(
  'models',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    modelKey: text('model_key').notNull(),
    revision: text('revision').notNull(),
    architecture: text('architecture').notNull(),
    parameterCount: bigint('parameter_count', { mode: 'bigint' }),
    quantization: text('quantization'),
    licenseId: text('license_id'),
    manifestUri: text('manifest_uri'),
    manifestHash: text('manifest_hash'),
    status: text('status').notNull().default('active'),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    modelKeyRevisionUnique: uniqueIndex('models_model_key_revision_unique').on(
      table.modelKey,
      table.revision,
    ),
    statusCheck: check(
      'models_status_check',
      sql`${table.status} in ('pending', 'active', 'inactive', 'deprecated', 'revoked')`,
    ),
  }),
);

export const modelShards = pgTable(
  'model_shards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    modelId: uuid('model_id')
      .notNull()
      .references(() => models.id),
    shardKey: text('shard_key').notNull(),
    firstLayer: integer('first_layer').notNull(),
    lastLayer: integer('last_layer').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256').notNull(),
    artifactUri: text('artifact_uri'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  },
  (table) => ({
    modelShardUnique: uniqueIndex('model_shards_model_id_shard_key_unique').on(
      table.modelId,
      table.shardKey,
    ),
    layerRangeCheck: check(
      'model_shards_layer_range_check',
      sql`${table.firstLayer} >= 0 and ${table.lastLayer} >= ${table.firstLayer}`,
    ),
  }),
);

export const executionPlans = pgTable(
  'execution_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    modelId: uuid('model_id')
      .notNull()
      .references(() => models.id),
    modelRevision: text('model_revision').notNull(),
    planHash: text('plan_hash').notNull(),
    planJson: jsonb('plan_json').$type<Record<string, unknown>>().notNull(),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    modelPlanUnique: uniqueIndex(
      'execution_plans_model_id_plan_hash_unique',
    ).on(table.modelId, table.planHash),
  }),
);

export const inferenceJobs = pgTable(
  'inference_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    modelId: uuid('model_id')
      .notNull()
      .references(() => models.id),
    status: text('status').notNull().default('QUEUED'),
    priority: integer('priority').notNull().default(0),
    /**
     * Discriminates user-submitted work from shadow jobs created by sampled
     * re-execution (Slice C). Existing rows remain 'user'.
     */
    purpose: text('purpose').notNull().default('user'),
    verificationOfJobId: uuid('verification_of_job_id').references(
      (): AnyPgColumn => inferenceJobs.id,
      { onDelete: 'cascade' },
    ),
    maxInputTokens: integer('max_input_tokens'),
    maxOutputTokens: integer('max_output_tokens'),
    deadlineAt: tz('deadline_at'),
    startedAt: tz('started_at'),
    completedAt: tz('completed_at'),
    failureCode: text('failure_code'),
    usageMetrics: jsonb('usage_metrics').$type<Record<string, unknown>>(),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    statusPriorityCreatedIdx: index('inference_jobs_status_priority_created_idx').on(
      table.status,
      table.priority,
      table.createdAt,
    ),
    statusCheck: check(
      'inference_jobs_status_check',
      sql`${table.status} in ('QUEUED', 'PLANNING', 'RESERVING', 'PREPARING', 'RUNNING', 'COMPLETED', 'RECOVERING', 'REPLANNING', 'FAILED', 'CANCELLED', 'EXPIRED', 'PENDING', 'RESERVED', 'ASSIGNED', 'READY', 'STREAMING')`,
    ),
    purposeCheck: check(
      'inference_jobs_purpose_check',
      sql`${table.purpose} in ('user', 'verification', 'worker_chat')`,
    ),
  }),
);

export const jobAssignments = pgTable(
  'job_assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => inferenceJobs.id),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id),
    executionPlanId: uuid('execution_plan_id')
      .notNull()
      .references(() => executionPlans.id),
    stageIndex: integer('stage_index').notNull(),
    /**
     * Replan attempt. Not listed in DATABASE_SCHEMA §2, but required by the
     * design's idempotency key `(job_id, stage_index, attempt)` and by the
     * scheduler's bounded replans (control-plane design §Jobs).
     */
    attempt: integer('attempt').notNull().default(0),
    leaseExpiresAt: tz('lease_expires_at'),
    status: text('status').notNull().default('ASSIGNED'),
    acceptedAt: tz('accepted_at'),
    releasedAt: tz('released_at'),
    failureCode: text('failure_code'),
  },
  (table) => ({
    workerStatusLeaseIdx: index('job_assignments_worker_status_lease_idx').on(
      table.workerId,
      table.status,
      table.leaseExpiresAt,
    ),
    jobStageAttemptUnique: uniqueIndex(
      'job_assignments_job_stage_attempt_unique',
    ).on(table.jobId, table.stageIndex, table.attempt),
    statusCheck: check(
      'job_assignments_status_check',
      sql`${table.status} in ('PENDING', 'RESERVED', 'ASSIGNED', 'ACCEPTED', 'READY', 'RUNNING', 'COMPLETED', 'FAILED', 'REJECTED', 'RELEASED', 'EXPIRED')`,
    ),
  }),
);

export const jobMetrics = pgTable(
  'job_metrics',
  {
    id: bigint('id', { mode: 'number' })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => inferenceJobs.id),
    assignmentId: uuid('assignment_id').references(() => jobAssignments.id),
    metricName: text('metric_name').notNull(),
    metricValue: doublePrecision('metric_value').notNull(),
    unit: text('unit'),
    observedAt: tz('observed_at').notNull().defaultNow(),
  },
  (table) => ({
    jobObservedIdx: index('job_metrics_job_observed_idx').on(
      table.jobId,
      table.observedAt,
    ),
  }),
);

export const verificationJobs = pgTable(
  'verification_jobs',
  {
    id: uuid('id').primaryKey(),
    sourceJobId: uuid('source_job_id')
      .notNull()
      .references(() => inferenceJobs.id, { onDelete: 'cascade' }),
    shadowJobId: uuid('shadow_job_id').references(() => inferenceJobs.id, {
      onDelete: 'set null',
    }),
    sourceAssignmentId: uuid('source_assignment_id').references(
      () => jobAssignments.id,
      { onDelete: 'set null' },
    ),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'cascade' }),
    verdict: text('verdict').notNull().default('PENDING'),
    reason: text('reason'),
    agreement: doublePrecision('agreement'),
    tokenCountRatio: doublePrecision('token_count_ratio'),
    createdAt: tz('created_at').notNull().defaultNow(),
    completedAt: tz('completed_at'),
  },
  (table) => ({
    sourceJobUnique: uniqueIndex('verification_jobs_source_job_id_key').on(
      table.sourceJobId,
    ),
    verdictCreatedIdx: index('verification_jobs_verdict_created_idx').on(
      table.verdict,
      table.createdAt,
    ),
    workerCompletedIdx: index('verification_jobs_worker_completed_idx').on(
      table.workerId,
      table.completedAt,
    ),
    verdictCheck: check(
      'verification_jobs_verdict_check',
      sql`${table.verdict} in ('PENDING', 'MATCH', 'MISMATCH', 'INCONCLUSIVE')`,
    ),
  }),
);

export const creditAccounts = pgTable(
  'credit_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerType: text('owner_type').notNull(),
    ownerId: uuid('owner_id').notNull(),
    availableUnits: bigint('available_units', { mode: 'number' })
      .notNull()
      .default(0),
    reservedUnits: bigint('reserved_units', { mode: 'number' })
      .notNull()
      .default(0),
    updatedAt: tz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    ownerUnique: uniqueIndex('credit_accounts_owner_unique').on(
      table.ownerType,
      table.ownerId,
    ),
  }),
);

export const creditTransactions = pgTable(
  'credit_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => creditAccounts.id),
    transactionType: text('transaction_type').notNull(),
    amountUnits: bigint('amount_units', { mode: 'number' }).notNull(),
    referenceType: text('reference_type'),
    referenceId: uuid('reference_id'),
    idempotencyKey: text('idempotency_key'),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    accountCreatedIdx: index('credit_transactions_account_created_idx').on(
      table.accountId,
      table.createdAt.desc(),
    ),
    idempotencyKeyUnique: uniqueIndex(
      'credit_transactions_idempotency_key_unique',
    ).on(table.idempotencyKey),
  }),
);

/**
 * Invite-only waitlist requests from the public website. Records interest only;
 * nothing here grants access. `(email, audience)` is unique so repeat
 * submissions are deduplicated, and `email` is CITEXT like `users.email`.
 */
export const waitlistEntries = pgTable(
  'waitlist_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: citext('email').notNull(),
    audience: text('audience').notNull(),
    tier: text('tier'),
    os: text('os'),
    gpu: text('gpu'),
    note: text('note'),
    source: text('source'),
    status: text('status').notNull().default('pending'),
    createdAt: tz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    emailAudienceUnique: uniqueIndex('waitlist_entries_email_audience_key').on(
      table.email,
      table.audience,
    ),
    statusCreatedIdx: index('waitlist_entries_status_created_idx').on(
      table.status,
      table.createdAt,
    ),
    audienceCheck: check(
      'waitlist_entries_audience_check',
      sql`${table.audience} in ('api', 'contributor', 'both')`,
    ),
    statusCheck: check(
      'waitlist_entries_status_check',
      sql`${table.status} in ('pending', 'invited', 'rejected')`,
    ),
  }),
);

export const workerReputation = pgTable('worker_reputation', {
  workerId: uuid('worker_id')
    .primaryKey()
    .references(() => workers.id, { onDelete: 'cascade' }),
  successfulJobs: bigint('successful_jobs', { mode: 'number' })
    .notNull()
    .default(0),
  failedJobs: bigint('failed_jobs', { mode: 'number' }).notNull().default(0),
  verifiedComputeUnits: bigint('verified_compute_units', { mode: 'number' })
    .notNull()
    .default(0),
  rollingUptimeSeconds: bigint('rolling_uptime_seconds', { mode: 'number' })
    .notNull()
    .default(0),
  verificationMatches: bigint('verification_matches', { mode: 'number' })
    .notNull()
    .default(0),
  verificationMismatches: bigint('verification_mismatches', { mode: 'number' })
    .notNull()
    .default(0),
  quarantinedAt: tz('quarantined_at'),
  quarantineReason: text('quarantine_reason'),
  lastVerifiedAt: tz('last_verified_at'),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});

/**
 * Durable per-worker, per-UTC-day request counter for the free worker chat
 * allowance. It stores no prompt or response content: one row per worker/day,
 * incremented atomically at admission and decremented when no output was
 * produced. `worker_id` cascades so deleting a worker removes its allowance.
 */
export const workerChatUsage = pgTable(
  'worker_chat_usage',
  {
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'cascade' }),
    usageDay: date('usage_day', { mode: 'string' }).notNull(),
    requestCount: integer('request_count').notNull().default(0),
    updatedAt: tz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    workerDayPrimaryKey: primaryKey({
      columns: [table.workerId, table.usageDay],
    }),
  }),
);
