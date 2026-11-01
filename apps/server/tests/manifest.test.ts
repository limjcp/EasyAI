import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalize } from '@easyai/contracts';
import { buildApp } from '../src/app.js';
import { mintApiKey } from '../src/auth/keys.js';
import { closeDb, db } from '../src/db/client.js';
import {
  apiKeys,
  executionPlans,
  modelShards,
  models,
  users,
} from '../src/db/schema.js';
import { canonicalJson, SEED_PLAN_HASH, SEED_PLAN_JSON } from '../src/db/seed.js';
import {
  ManifestError,
  registerModel,
  verifyManifest,
} from '../src/models/registry.js';

/**
 * Manifest verification is unit-level; registration and the admin route are
 * integration-level and expect a migrated database (see `db:migrate`).
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const modelKey = `manifest-test-${runId}`;
const derivedModelKey = `manifest-derived-${runId}`;
const userId = randomUUID();
const email = `manifest-test-${runId}@example.test`;
const originalPubkey = process.env.TRUSTED_MANIFEST_PUBKEY;

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const rawPublicKey = (
  publicKey.export({ format: 'der', type: 'spki' }) as Buffer
).subarray(-32);

let adminKeySecret = '';
let chatKeySecret = '';
let registeredModelId = '';
let adminRegisteredModelId = '';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function digest(value: unknown): Buffer {
  return createHash('sha256').update(canonicalize(value)).digest();
}

function signManifest<T extends Record<string, unknown>>(
  payload: T,
  key: KeyObject = privateKey,
): T & { signature: string } {
  return {
    ...payload,
    signature: sign(null, digest(payload), key).toString('base64'),
  };
}

function baseManifest(overrides: Record<string, unknown> = {}) {
  return {
    modelKey,
    revision: 'r1',
    architecture: 'dense-test',
    layers: 46,
    parameterCount: 27_000_000_000,
    quantization: 'q8',
    shards: [
      {
        shardKey: 's0',
        firstLayer: 0,
        lastLayer: 14,
        sha256: 'a'.repeat(64),
        sizeBytes: 9_000_000_000,
        artifactUri: `test://${modelKey}/s0`,
      },
    ],
    plan: {
      template: 'manifest-test',
      stages: [
        {
          stageIndex: 0,
          shardKey: 's0',
          firstLayer: 0,
          lastLayer: 14,
          requiredVramMb: 9_500,
        },
      ],
    },
    ...overrides,
  };
}

beforeAll(async () => {
  process.env.TRUSTED_MANIFEST_PUBKEY = rawPublicKey.toString('base64');

  await db.insert(users).values({
    id: userId,
    email,
    status: 'active',
  });
  adminKeySecret = (await mintApiKey(userId, ['admin'])).secret;
  chatKeySecret = (await mintApiKey(userId, ['chat'])).secret;
});

afterAll(async () => {
  try {
    if (registeredModelId) {
      await db
        .delete(executionPlans)
        .where(eq(executionPlans.modelId, registeredModelId));
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, registeredModelId));
    }
    if (adminRegisteredModelId) {
      await db
        .delete(executionPlans)
        .where(eq(executionPlans.modelId, adminRegisteredModelId));
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, adminRegisteredModelId));
    }
    await db.delete(models).where(eq(models.modelKey, modelKey));
    await db.delete(models).where(eq(models.modelKey, derivedModelKey));
    await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  } finally {
    if (originalPubkey === undefined) {
      delete process.env.TRUSTED_MANIFEST_PUBKEY;
    } else {
      process.env.TRUSTED_MANIFEST_PUBKEY = originalPubkey;
    }
    await closeDb();
  }
});

describe('manifest', () => {
  it('rejects tampered shard hash', async () => {
    const good = {
      modelKey: 'm27',
      revision: 'r1',
      layers: 46,
      shards: [
        {
          shardKey: 's0',
          firstLayer: 0,
          lastLayer: 14,
          sha256: 'a'.repeat(64),
        },
      ],
      signature: 'valid-for-fixture',
    };

    await expect(
      verifyManifest({
        ...good,
        shards: [
          {
            shardKey: 's0',
            firstLayer: 0,
            lastLayer: 14,
            sha256: 'b'.repeat(64),
          },
        ],
      }),
    ).rejects.toThrow(/signature|hash/i);
  });

  it('verifies a correctly signed manifest and returns canonical hashes', async () => {
    const unsigned = baseManifest();
    const manifest = signManifest(unsigned);

    const result = await verifyManifest(manifest);

    expect(result.manifestHash).toBe(sha256Hex(canonicalize(unsigned)));
    expect(result.planHash).toBe(
      sha256Hex(canonicalize(unsigned.plan)),
    );
    expect(result.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a tampered plan even when the shards are untouched', async () => {
    const manifest = signManifest(baseManifest());
    const tampered = {
      ...manifest,
      plan: {
        ...manifest.plan,
        template: 'tampered',
      },
    };

    await expect(verifyManifest(tampered)).rejects.toThrow(
      /signature|hash/i,
    );
  });

  it('wraps an invalid execution plan as ManifestError', async () => {
    const manifest = signManifest(
      baseManifest({
        plan: {
          stages: [],
        },
      }),
    );

    await expect(verifyManifest(manifest)).rejects.toBeInstanceOf(
      ManifestError,
    );
    await expect(verifyManifest(manifest)).rejects.toThrow(/signature|hash/i);
  });

  it('accepts an SPKI PEM trust anchor as well as raw base64', async () => {
    process.env.TRUSTED_MANIFEST_PUBKEY = publicKey
      .export({ format: 'pem', type: 'spki' })
      .toString();
    try {
      const result = await verifyManifest(signManifest(baseManifest()));
      expect(result.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      process.env.TRUSTED_MANIFEST_PUBKEY = rawPublicKey.toString('base64');
    }
  });

  it('derives a deterministic plan for a minimal brief-shaped manifest', async () => {
    const unsigned = {
      modelKey: derivedModelKey,
      revision: 'r1',
      layers: 46,
      shards: [
        {
          shardKey: 's0',
          firstLayer: 0,
          lastLayer: 14,
          sha256: 'a'.repeat(64),
        },
      ],
    };
    const manifest = signManifest(unsigned);

    const first = await verifyManifest(manifest);
    const second = await verifyManifest(manifest);

    expect(first).toEqual(second);
    expect(first.planHash).toBe(
      sha256Hex(
        canonicalize({
          modelKey: derivedModelKey,
          revision: 'r1',
          layerCount: 46,
          stages: [
            {
              stageIndex: 0,
              shardKey: 's0',
              firstLayer: 0,
              lastLayer: 14,
            },
          ],
        }),
      ),
    );
  });

  it('canonicalizes exactly like the Task 2 seed plan_hash scheme', async () => {
    expect(canonicalize(SEED_PLAN_JSON)).toBe(canonicalJson(SEED_PLAN_JSON));
    expect(sha256Hex(canonicalize(SEED_PLAN_JSON))).toBe(SEED_PLAN_HASH);

    const manifest = signManifest(
      baseManifest({
        modelKey: derivedModelKey,
        plan: SEED_PLAN_JSON,
      }),
    );
    const result = await verifyManifest(manifest);
    expect(result.planHash).toBe(SEED_PLAN_HASH);
  });
});

describe('model registry', () => {
  it('registers model, shards, and plan in one idempotent transaction', async () => {
    const manifest = signManifest(baseManifest());

    const first = await registerModel(manifest);
    registeredModelId = first.modelId;

    expect(first.modelId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(first.planId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const [model] = await db
      .select()
      .from(models)
      .where(eq(models.id, first.modelId));
    expect(model?.modelKey).toBe(modelKey);
    expect(model?.revision).toBe('r1');
    expect(model?.architecture).toBe('dense-test');
    expect(model?.manifestHash).toBe(sha256Hex(canonicalize(baseManifest())));

    const shards = await db
      .select()
      .from(modelShards)
      .where(eq(modelShards.modelId, first.modelId));
    expect(shards).toHaveLength(1);
    expect(shards[0]?.sha256).toBe('a'.repeat(64));

    const [plan] = await db
      .select()
      .from(executionPlans)
      .where(eq(executionPlans.id, first.planId));
    expect(plan?.planHash).toBe(
      sha256Hex(canonicalize(baseManifest().plan)),
    );
    expect(plan?.planHash).toBe(
      sha256Hex(canonicalize(plan?.planJson)),
    );
    expect(plan?.planJson).toEqual(baseManifest().plan);

    const second = await registerModel(manifest);
    expect(second).toEqual(first);

    const planRows = await db
      .select()
      .from(executionPlans)
      .where(eq(executionPlans.modelId, first.modelId));
    expect(planRows).toHaveLength(1);
  });

  it('rejects an invalid signature before writing anything', async () => {
    const manifest = signManifest(
      baseManifest({ modelKey: `${modelKey}-rejected` }),
    );
    const tampered = {
      ...manifest,
      shards: manifest.shards.map((shard) => ({
        ...shard,
        sha256: 'b'.repeat(64),
      })),
    };

    await expect(registerModel(tampered)).rejects.toThrow(
      /signature|hash/i,
    );
    const rows = await db
      .select()
      .from(models)
      .where(eq(models.modelKey, `${modelKey}-rejected`));
    expect(rows).toHaveLength(0);
  });
});

describe('POST /v1/admin/models', () => {
  it('requires user auth and the admin scope', async () => {
    const app = buildApp();
    const manifest = signManifest(baseManifest());

    const anonymous = await app.inject({
      method: 'POST',
      url: '/v1/admin/models',
      payload: manifest,
    });
    expect(anonymous.statusCode).toBe(401);

    const nonAdmin = await app.inject({
      method: 'POST',
      url: '/v1/admin/models',
      headers: { authorization: `Bearer ${chatKeySecret}` },
      payload: manifest,
    });
    expect(nonAdmin.statusCode).toBe(403);
    expect(nonAdmin.json()).toEqual({ error: { code: 'FORBIDDEN' } });
  });

  it('returns 400 INVALID_MANIFEST for a bad signature', async () => {
    const app = buildApp();
    const manifest = signManifest(
      baseManifest({
        modelKey: `${modelKey}-bad`,
        revision: 'r9',
      }),
    );
    const tampered = { ...manifest, layers: 47 };

    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/models',
      headers: { authorization: `Bearer ${adminKeySecret}` },
      payload: tampered,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'INVALID_MANIFEST' },
    });
    const rows = await db
      .select()
      .from(models)
      .where(eq(models.modelKey, `${modelKey}-bad`));
    expect(rows).toHaveLength(0);
  });

  it('stores a signed manifest and returns 201 with the ids', async () => {
    const app = buildApp();
    const manifest = signManifest(
      baseManifest({
        modelKey: derivedModelKey,
        revision: 'r2',
      }),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/models',
      headers: { authorization: `Bearer ${adminKeySecret}` },
      payload: manifest,
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    adminRegisteredModelId = body.modelId;
    expect(body).toEqual({
      modelId: expect.any(String),
      planId: expect.any(String),
    });

    const [model] = await db
      .select()
      .from(models)
      .where(eq(models.id, body.modelId));
    expect(model?.modelKey).toBe(derivedModelKey);

    const [plan] = await db
      .select()
      .from(executionPlans)
      .where(eq(executionPlans.id, body.planId));
    expect(plan?.planHash).toBe(
      sha256Hex(canonicalize(manifest.plan)),
    );
  });
});
