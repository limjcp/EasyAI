import { createHash, randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config } from '../config.js';
import { closeDb, db } from './client.js';
import {
  apiKeys,
  executionPlans,
  modelShards,
  models,
  users,
  workers,
} from './schema.js';

const BASE62 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Stable identifiers make the seed repeatable and referenceable by tests. */
export const SEED_IDS = {
  userId: '01900000-0000-7000-8000-000000000001',
  apiKeyId: '01900000-0000-7000-8000-000000000002',
  modelId: '01900000-0000-7000-8000-000000000003',
  planId: '01900000-0000-7000-8000-000000000006',
  workerIds: [
    '01900000-0000-7000-8000-000000000007',
    '01900000-0000-7000-8000-000000000008',
  ],
  shardIds: [
    '01900000-0000-7000-8000-000000000010',
    '01900000-0000-7000-8000-000000000011',
    '01900000-0000-7000-8000-000000000012',
  ],
} as const;

export const SEED_MODEL = {
  modelKey: 'm27',
  revision: 'r1',
  architecture: 'dense-test',
  parameterCount: 27_000_000_000n,
  quantization: 'q8',
  licenseId: 'seed-placeholder-license',
  manifestUri: 'seed://m27/r1/manifest.json',
  manifestHash: sha256Hex('easyai-seed:m27:r1:manifest-placeholder'),
  status: 'active',
} as const;

export const SEED_SHARDS = [
  { shardKey: 's0', firstLayer: 0, lastLayer: 14 },
  { shardKey: 's1', firstLayer: 15, lastLayer: 30 },
  { shardKey: 's2', firstLayer: 31, lastLayer: 45 },
] as const;

export const SEED_PLAN_JSON = {
  modelKey: SEED_MODEL.modelKey,
  revision: SEED_MODEL.revision,
  template: 'm27-dense-test-q8-3stage',
  layerCount: 46,
  stages: SEED_SHARDS.map((shard, stageIndex) => ({
    stageIndex,
    shardKey: shard.shardKey,
    firstLayer: shard.firstLayer,
    lastLayer: shard.lastLayer,
    estimatedComputeSeconds: 4,
    estimatedTransferSeconds: 0.5,
    requiredVramMb: 9_500,
  })),
  totalEstimatedComputeSeconds: 12,
} as const;

export const SEED_PLAN_HASH = sha256Hex(canonicalJson(SEED_PLAN_JSON));

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Recursively sorts object keys so the hash is independent of key order. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function generateApiKeySecret(): string {
  let secret = 'oc_sk_';
  for (let index = 0; index < 32; index += 1) {
    secret += BASE62[randomInt(0, BASE62.length)];
  }
  return secret;
}

function hashApiKey(secret: string): string {
  return sha256Hex(`${config.API_KEY_PEPPER}${secret}`);
}

export interface SeedResult {
  userId: string;
  modelId: string;
  planId: string;
  workerIds: string[];
  planHash: string;
  /** Present only when this run created the API key; never persisted. */
  apiKeySecret: string | null;
}

/**
 * Idempotent development seed. Upserts by stable IDs / natural unique keys, so
 * running it repeatedly leaves exactly the seeded rows. The API key secret is
 * printed only by the caller, and only when the row is first created.
 */
export async function seed(): Promise<SeedResult> {
  const candidateSecret = generateApiKeySecret();
  let apiKeySecret: string | null = null;
  let seededModelId: string = SEED_IDS.modelId;

  await db.transaction(async (tx) => {
    await tx
      .insert(users)
      .values({
        id: SEED_IDS.userId,
        email: 'seed@easyai.local',
        status: 'active',
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: 'seed@easyai.local',
          status: 'active',
          updatedAt: new Date(),
        },
      });

    const insertedKey = await tx
      .insert(apiKeys)
      .values({
        id: SEED_IDS.apiKeyId,
        userId: SEED_IDS.userId,
        keyPrefix: candidateSecret.slice(0, 12),
        keyHash: hashApiKey(candidateSecret),
        scopes: ['chat'],
      })
      .onConflictDoNothing({ target: apiKeys.id })
      .returning({ id: apiKeys.id });
    if (insertedKey.length > 0) {
      apiKeySecret = candidateSecret;
    }

    const [seededModel] = await tx
      .insert(models)
      .values({
        id: SEED_IDS.modelId,
        ...SEED_MODEL,
      })
      .onConflictDoUpdate({
        target: [models.modelKey, models.revision],
        set: {
          architecture: SEED_MODEL.architecture,
          parameterCount: SEED_MODEL.parameterCount,
          quantization: SEED_MODEL.quantization,
          licenseId: SEED_MODEL.licenseId,
          manifestUri: SEED_MODEL.manifestUri,
          manifestHash: SEED_MODEL.manifestHash,
          status: SEED_MODEL.status,
        },
      })
      .returning({ id: models.id });
    if (!seededModel) {
      throw new Error('seed failed to upsert the m27/r1 model row');
    }
    seededModelId = seededModel.id;

    for (const [index, shard] of SEED_SHARDS.entries()) {
      await tx
        .insert(modelShards)
        .values({
          id: SEED_IDS.shardIds[index],
          modelId: seededModelId,
          shardKey: shard.shardKey,
          firstLayer: shard.firstLayer,
          lastLayer: shard.lastLayer,
          sizeBytes: 9_000_000_000,
          sha256: sha256Hex(
            `easyai-seed:m27:r1:${shard.shardKey}:placeholder`,
          ),
          artifactUri: `seed://m27/r1/${shard.shardKey}`,
          metadata: {
            firstLayer: shard.firstLayer,
            lastLayer: shard.lastLayer,
          },
        })
        .onConflictDoUpdate({
          target: [modelShards.modelId, modelShards.shardKey],
          set: {
            firstLayer: shard.firstLayer,
            lastLayer: shard.lastLayer,
            sizeBytes: 9_000_000_000,
            sha256: sha256Hex(
              `easyai-seed:m27:r1:${shard.shardKey}:placeholder`,
            ),
            artifactUri: `seed://m27/r1/${shard.shardKey}`,
            metadata: {
              firstLayer: shard.firstLayer,
              lastLayer: shard.lastLayer,
            },
          },
        });
    }

    await tx
      .insert(executionPlans)
      .values({
        id: SEED_IDS.planId,
        modelId: seededModelId,
        modelRevision: SEED_MODEL.revision,
        planHash: SEED_PLAN_HASH,
        planJson: SEED_PLAN_JSON,
      })
      .onConflictDoUpdate({
        target: executionPlans.id,
        set: {
          modelId: seededModelId,
          modelRevision: SEED_MODEL.revision,
          planHash: SEED_PLAN_HASH,
          planJson: SEED_PLAN_JSON,
        },
      });

    for (const [index, workerId] of SEED_IDS.workerIds.entries()) {
      await tx
        .insert(workers)
        .values({
          id: workerId,
          ownerUserId: SEED_IDS.userId,
          devicePublicKey: Buffer.from(
            `seed-mock-worker-${index + 1}-ed25519-public-key`,
            'utf8',
          ),
          status: 'active',
          clientVersion: 'mock-worker/0.1.0',
          protocolVersion: '1.0',
          regionCode: 'local',
          lastSeenAt: new Date(),
          revokedAt: null,
        })
        .onConflictDoUpdate({
          target: workers.id,
          set: {
            ownerUserId: SEED_IDS.userId,
            status: 'active',
            clientVersion: 'mock-worker/0.1.0',
            protocolVersion: '1.0',
            regionCode: 'local',
            lastSeenAt: new Date(),
            revokedAt: null,
          },
        });
    }
  });

  return {
    userId: SEED_IDS.userId,
    modelId: seededModelId,
    planId: SEED_IDS.planId,
    workerIds: [...SEED_IDS.workerIds],
    planHash: SEED_PLAN_HASH,
    apiKeySecret,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const result = await seed();
    if (result.apiKeySecret) {
      console.log(
        `[db:seed] API key created (shown once): ${result.apiKeySecret}`,
      );
    } else {
      console.log(
        '[db:seed] API key already existed; its secret is not shown again',
      );
    }
    console.log(
      `[db:seed] user=${result.userId} model=${result.modelId} plan=${result.planId} plan_hash=${result.planHash} workers=${result.workerIds.length}`,
    );
  } catch (error) {
    console.error('[db:seed] failed:', error);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}
