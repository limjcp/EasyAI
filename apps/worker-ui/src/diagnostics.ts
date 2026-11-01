/**
 * Diagnostics bundle: `{ profile, logTail, policy }`.
 *
 * A support bundle leaves this computer, so it must never contain a
 * credential. Redaction is defense in depth:
 * 1. keys that name a secret are replaced wholesale, even if the value is
 *    unusual (enroll/session/refresh/status tokens, private keys, passwords);
 * 2. known secret *values* are replaced wherever they appear (longest first,
 *    so `seed-x-long` is not half-redacted by a shorter prefix);
 * 3. free text is scrubbed for bearer/basic credentials, PEM private key
 *    blocks, JWTs, and dev seed enroll tokens.
 *
 * The bundle is always the same three keys, so the UI can show and export one
 * stable artifact.
 */

export const REDACTED = '[redacted]';
export const REDACTED_PRIVATE_KEY = '[redacted private key]';

export interface DiagnosticsBundle {
  profile: Record<string, unknown>;
  logTail: string;
  policy: unknown;
}

export interface DiagnosticsBundleInput {
  profile?: unknown;
  logTail?: unknown;
  /** Alias accepted by the plan's example (`{ enrollToken, log }`). */
  log?: unknown;
  policy?: unknown;
  /** Extra literal values that must never leave the device. */
  secrets?: readonly string[];
}

/** Keys whose entire value is a credential, matched case-insensitively. */
const SECRET_KEY =
  /^(?:enroll_?token|session_?token|refresh_?token|status_?token|access_?token|api_?key|authorization|token|password|passphrase|secret|client_?secret|private_?key(?:_?pem)?|device_?private_?key)$/i;

const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const PEM_PRIVATE_KEY =
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/g;
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
// Non-production enroll tokens are recognizable by prefix (`seed-enroll-*`).
const SEED_ENROLL_TOKEN = /\bseed-enroll-[A-Za-z0-9._-]+/g;

const MAX_DEPTH = 24;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scrubs free text (a log tail, an error string, a profile note). */
export function redactText(
  text: string,
  secrets: readonly string[] = [],
): string {
  let result = text;

  // Longest first: a shorter secret must not break a longer one into pieces.
  const ordered = [...secrets]
    .filter((secret) => secret.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const secret of ordered) {
    result = result.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED);
  }

  return result
    .replace(PEM_PRIVATE_KEY, REDACTED_PRIVATE_KEY)
    .replace(BEARER_OR_BASIC, `$1 ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(SEED_ENROLL_TOKEN, REDACTED);
}

/** Recursively redacts a JSON-like value (objects, arrays, strings, scalars). */
export function redactValue(
  value: unknown,
  secrets: readonly string[] = [],
  depth = 0,
): unknown {
  if (depth > MAX_DEPTH) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return redactText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, secrets, depth + 1));
  }
  if (typeof value === 'object' && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key)
        ? REDACTED
        : redactValue(entry, secrets, depth + 1);
    }
    return output;
  }
  return value;
}

function asProfile(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

/**
 * Builds the exportable bundle. Every string in the result is redacted, so
 * callers may pass a raw log tail and the current policy without pre-cleaning.
 */
export function buildDiagnosticsBundle(
  input: DiagnosticsBundleInput = {},
): DiagnosticsBundle {
  const secrets = input.secrets ?? [];
  const logTail =
    typeof input.logTail === 'string'
      ? input.logTail
      : typeof input.log === 'string'
        ? input.log
        : '';

  return {
    profile: redactValue(
      asProfile(input.profile),
      secrets,
    ) as Record<string, unknown>,
    logTail: redactText(logTail, secrets),
    policy: redactValue(input.policy ?? null, secrets),
  };
}

/** `easyai-worker-diagnostics-2026-11-01T12-34-56-789Z.json` */
export function diagnosticsFileName(date: Date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `easyai-worker-diagnostics-${stamp}.json`;
}
