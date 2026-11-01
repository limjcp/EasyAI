import {
  createHash,
  createPublicKey,
  verify as verifyEd25519,
  type KeyObject,
} from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import {
  ManifestSchema,
  PlanSchema,
  canonicalize,
  type Manifest,
  type Plan,
} from '@easyai/contracts';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { executionPlans, modelShards, models } from '../db/schema.js';

/** Ed25519 SPKI DER prefix for a raw 32-byte public key. */
const ED25519_SPKI_PREFIX = Buffer.from(
  '302a300506032b6570032100',
  'hex',
);

const BASE64_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_PUBLIC_KEY_BYTES = 32;

/**
 * Manifest validation failure. Everything is fail-closed: malformed shape,
 * bad trust anchor, malformed signature, or a signature/hash mismatch all
 * surface as `INVALID_MANIFEST` and no database write happens.
 */
export class ManifestError extends Error {
  readonly code = 'INVALID_MANIFEST';

  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Accepts standard or URL-safe base64. Node's decoder is lenient, so a strict
 * character check and a round-trip comparison keep malformed input from being
 * silently interpreted as a different byte sequence.
 */
function decodeBase64(value: string): Buffer | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || !BASE64_PATTERN.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const bytes = Buffer.from(normalized, 'base64');
    const reencoded = bytes
      .toString('base64')
      .replace(/=+$/, '');
    if (reencoded !== normalized.replace(/=+$/, '')) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

function rawEd25519PublicKey(bytes: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Parses `TRUSTED_MANIFEST_PUBKEY`. Supported encodings:
 * - PEM SPKI (`-----BEGIN PUBLIC KEY-----`)
 * - base64/base64url raw 32-byte Ed25519 key
 * - base64/base64url SPKI DER
 * - raw UTF-8 bytes of a 32-byte key (last-resort "raw" form)
 */
function loadTrustedManifestPublicKey(): KeyObject {
  const configured =
    process.env.TRUSTED_MANIFEST_PUBKEY ?? config.TRUSTED_MANIFEST_PUBKEY;
  const value = configured?.trim() ?? '';
  if (value.length === 0) {
    throw new ManifestError(
      'manifest signature verification failed: TRUSTED_MANIFEST_PUBKEY is not configured',
    );
  }

  if (value.includes('-----BEGIN')) {
    try {
      return createPublicKey(value);
    } catch {
      throw new ManifestError(
        'manifest signature verification failed: TRUSTED_MANIFEST_PUBKEY PEM is invalid',
      );
    }
  }

  const decoded = decodeBase64(value);
  if (decoded?.length === ED25519_PUBLIC_KEY_BYTES) {
    try {
      return rawEd25519PublicKey(decoded);
    } catch {
      throw new ManifestError(
        'manifest signature verification failed: TRUSTED_MANIFEST_PUBKEY is not an Ed25519 key',
      );
    }
  }
  if (decoded && decoded.length > 0) {
    try {
      return createPublicKey({
        key: decoded,
        format: 'der',
        type: 'spki',
      });
    } catch {
      // Fall through to the raw-bytes interpretation.
    }
  }

  const raw = Buffer.from(value, 'utf8');
  if (raw.length === ED25519_PUBLIC_KEY_BYTES) {
    try {
      return rawEd25519PublicKey(raw);
    } catch {
      // Fall through to the uniform failure below.
    }
  }

  throw new ManifestError(
    'manifest signature verification failed: TRUSTED_MANIFEST_PUBKEY is not a valid Ed25519 public key',
  );
}

/** Deterministic fallback plan when a manifest carries no explicit plan. */
function derivePlan(manifest: Manifest): Plan {
  return {
    modelKey: manifest.modelKey,
    revision: manifest.revision,
    layerCount: manifest.layers,
    stages: manifest.shards.map((shard, stageIndex) => ({
      stageIndex,
      shardKey: shard.shardKey,
      firstLayer: shard.firstLayer,
      lastLayer: shard.lastLayer,
    })),
  };
}

interface VerifiedManifest {
  manifest: Manifest;
  plan: Plan;
  manifestHash: string;
  planHash: string;
}

/**
 * Parses and verifies a signed manifest. The signature is Ed25519 over the
 * 32-byte SHA-256 digest of canonical JSON (recursively sorted keys, UTF-8)
 * with the top-level `signature` field removed.
 */
async function verifyAndParse(manifestJson: unknown): Promise<VerifiedManifest> {
  const parsed = ManifestSchema.safeParse(manifestJson);
  if (!parsed.success) {
    throw new ManifestError(
      'manifest hash/signature verification failed: invalid manifest schema',
    );
  }

  const { signature, ...payload } = parsed.data;
  const manifestHash = sha256Hex(canonicalize(payload));

  let plan: Plan;
  try {
    plan = PlanSchema.parse(parsed.data.plan ?? derivePlan(parsed.data));
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ManifestError(
        'manifest hash/plan verification failed: invalid execution plan',
      );
    }
    throw error;
  }
  const planHash = sha256Hex(canonicalize(plan));

  const signatureBytes = decodeBase64(signature);
  if (
    signatureBytes === null ||
    signatureBytes.length !== ED25519_SIGNATURE_BYTES
  ) {
    throw new ManifestError(
      'manifest signature verification failed: signature must be 64 base64-encoded bytes',
    );
  }

  const publicKey = loadTrustedManifestPublicKey();
  let valid = false;
  try {
    valid = verifyEd25519(
      null,
      Buffer.from(manifestHash, 'hex'),
      publicKey,
      signatureBytes,
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new ManifestError('manifest signature verification failed');
  }

  return {
    manifest: parsed.data,
    plan,
    manifestHash,
    planHash,
  };
}

/** Verifies a signed manifest and returns its canonical manifest/plan hashes. */
export async function verifyManifest(
  manifestJson: unknown,
): Promise<{ manifestHash: string; planHash: string }> {
  const { manifestHash, planHash } = await verifyAndParse(manifestJson);
  return { manifestHash, planHash };
}

function parameterCountToBigInt(
  value: number | string | undefined,
): bigint | null {
  if (value === undefined) {
    return null;
  }
  return BigInt(value);
}

const UNSPECIFIED_ARCHITECTURE = 'unspecified';

/**
 * Verifies and registers a model revision, its shards, and its execution plan
 * in one database transaction. Re-registering the same signed manifest is
 * idempotent: existing model/shard rows are updated and the existing plan row
 * (same `model_id` + `plan_hash`) is reused.
 */
export async function registerModel(
  manifestJson: unknown,
): Promise<{ modelId: string; planId: string }> {
  const verified = await verifyAndParse(manifestJson);
  const { manifest, plan, manifestHash, planHash } = verified;
  const architecture = manifest.architecture ?? UNSPECIFIED_ARCHITECTURE;

  return db.transaction(async (tx) => {
    const [model] = await tx
      .insert(models)
      .values({
        modelKey: manifest.modelKey,
        revision: manifest.revision,
        architecture,
        parameterCount: parameterCountToBigInt(manifest.parameterCount),
        quantization: manifest.quantization ?? null,
        licenseId: manifest.licenseId ?? null,
        manifestUri: manifest.manifestUri ?? null,
        manifestHash,
        status: manifest.status ?? 'active',
      })
      .onConflictDoUpdate({
        target: [models.modelKey, models.revision],
        set: {
          architecture,
          parameterCount: parameterCountToBigInt(manifest.parameterCount),
          quantization: manifest.quantization ?? null,
          licenseId: manifest.licenseId ?? null,
          manifestUri: manifest.manifestUri ?? null,
          manifestHash,
          ...(manifest.status === undefined
            ? {}
            : { status: manifest.status }),
        },
      })
      .returning({ id: models.id });

    if (!model) {
      throw new Error('model registration failed to upsert the model row');
    }

    for (const shard of manifest.shards) {
      await tx
        .insert(modelShards)
        .values({
          modelId: model.id,
          shardKey: shard.shardKey,
          firstLayer: shard.firstLayer,
          lastLayer: shard.lastLayer,
          sizeBytes: shard.sizeBytes ?? null,
          sha256: shard.sha256.toLowerCase(),
          artifactUri: shard.artifactUri ?? null,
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
            sizeBytes: shard.sizeBytes ?? null,
            sha256: shard.sha256.toLowerCase(),
            artifactUri: shard.artifactUri ?? null,
            metadata: {
              firstLayer: shard.firstLayer,
              lastLayer: shard.lastLayer,
            },
          },
        });
    }

    const [existingPlan] = await tx
      .select({ id: executionPlans.id })
      .from(executionPlans)
      .where(
        and(
          eq(executionPlans.modelId, model.id),
          eq(executionPlans.planHash, planHash),
        ),
      )
      .limit(1);

    if (existingPlan) {
      return { modelId: model.id, planId: existingPlan.id };
    }

    // A concurrent registration may have inserted the same (model_id,
    // plan_hash) between the lookup above and this insert; the unique index
    // makes the loser fall back to the winner's row instead of duplicating it.
    const [planRow] = await tx
      .insert(executionPlans)
      .values({
        modelId: model.id,
        modelRevision: manifest.revision,
        planHash,
        planJson: plan as Record<string, unknown>,
      })
      .onConflictDoNothing({
        target: [executionPlans.modelId, executionPlans.planHash],
      })
      .returning({ id: executionPlans.id });

    if (planRow) {
      return { modelId: model.id, planId: planRow.id };
    }

    const [racedPlan] = await tx
      .select({ id: executionPlans.id })
      .from(executionPlans)
      .where(
        and(
          eq(executionPlans.modelId, model.id),
          eq(executionPlans.planHash, planHash),
        ),
      )
      .limit(1);
    if (!racedPlan) {
      throw new Error('model registration failed to insert the plan row');
    }

    return { modelId: model.id, planId: racedPlan.id };
  });
}
