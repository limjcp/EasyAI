import { z } from 'zod';

/**
 * Canonical JSON used for every manifest/plan hash: recursively sort object
 * keys, keep array order, then serialize with `JSON.stringify` (UTF-8 at the
 * hashing boundary). This deliberately mirrors the Task 2 seed canonicalizer
 * in `apps/server/src/db/seed.ts`; `manifest.test.ts` pins the two together so
 * existing `plan_hash` values remain valid.
 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeys(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortKeys(record[key])]),
    );
  }
  return value;
}

export function canonicalize(value: unknown): string {
  const text = JSON.stringify(sortKeys(value));
  if (text === undefined) {
    throw new Error('value is not representable as canonical JSON');
  }
  return text;
}

/** Backwards-compatible name used by the Task 2 seed. */
export const canonicalJson = canonicalize;

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

const layerRange = z.object({
  firstLayer: z.number().int().nonnegative(),
  lastLayer: z.number().int().nonnegative(),
});

export const ManifestShardSchema = layerRange
  .extend({
    shardKey: z.string().min(1).max(256),
    sha256: z
      .string()
      .regex(SHA256_HEX_PATTERN, 'sha256 must be exactly 64 hex characters'),
    sizeBytes: z.number().int().nonnegative().optional(),
    artifactUri: z.string().min(1).max(2048).optional(),
  })
  .passthrough()
  .superRefine((shard, context) => {
    if (shard.lastLayer < shard.firstLayer) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lastLayer'],
        message: 'lastLayer must be greater than or equal to firstLayer',
      });
    }
  });

/** One execution-plan stage. Extra planner fields pass through untouched. */
export const PlanStageSchema = layerRange
  .extend({
    stageIndex: z.number().int().nonnegative(),
    shardKey: z.string().min(1).max(256).optional(),
    workerGroup: z.string().min(1).max(256).optional(),
  })
  .passthrough()
  .superRefine((stage, context) => {
    if (stage.lastLayer < stage.firstLayer) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lastLayer'],
        message: 'lastLayer must be greater than or equal to firstLayer',
      });
    }
  });

/**
 * Execution plan persisted as `execution_plans.plan_json` and consumed by the
 * scheduler. Field names mirror NETWORK_PROTOCOL §4–§5 (`stageIndex`,
 * `firstLayer`, `lastLayer`, `workerGroup`).
 */
export const PlanSchema = z
  .object({
    stages: z.array(PlanStageSchema).min(1),
  })
  .passthrough()
  .superRefine((plan, context) => {
    const seen = new Set<number>();
    plan.stages.forEach((stage, index) => {
      if (seen.has(stage.stageIndex)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['stages', index, 'stageIndex'],
          message: 'stageIndex must be unique',
        });
      }
      seen.add(stage.stageIndex);
    });
  });

/**
 * Signed model manifest. The signature covers `sha256(canonicalize(manifest
 * without the top-level signature field))` with Ed25519.
 */
export const ManifestSchema = z
  .object({
    modelKey: z.string().min(1).max(256),
    revision: z.string().min(1).max(256),
    /** Optional manifest metadata; `registerModel` records `unspecified` when absent. */
    architecture: z.string().min(1).max(256).optional(),
    layers: z.number().int().positive(),
    parameterCount: z
      .union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)])
      .optional(),
    quantization: z.string().min(1).max(128).optional(),
    licenseId: z.string().min(1).max(512).optional(),
    manifestUri: z.string().min(1).max(2048).optional(),
    status: z
      .enum(['pending', 'active', 'inactive', 'deprecated', 'revoked'])
      .optional(),
    shards: z.array(ManifestShardSchema).min(1),
    /** Optional explicit plan; a deterministic one is derived when absent. */
    plan: PlanSchema.optional(),
    signature: z.string().min(1).max(4096),
  })
  .passthrough()
  .superRefine((manifest, context) => {
    const seen = new Set<string>();
    manifest.shards.forEach((shard, index) => {
      if (seen.has(shard.shardKey)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['shards', index, 'shardKey'],
          message: 'shardKey must be unique',
        });
      }
      seen.add(shard.shardKey);
    });
  });

export type ManifestShard = z.infer<typeof ManifestShardSchema>;
export type PlanStage = z.infer<typeof PlanStageSchema>;
export type Plan = z.infer<typeof PlanSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
