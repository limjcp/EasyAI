#!/usr/bin/env node
/**
 * Public site smoke test.
 *
 * Always checks that every required static route exists in `apps/web/dist`.
 * When `SITE_BASE_URL` is set, also checks the routes through a running
 * server (Caddy or an equivalent local static server), verifies the
 * unauthenticated API and cache behavior, proves each GitHub latest-release
 * download (Windows installer and both macOS DMGs) matches its published
 * SHA-256, and verifies `/updates/latest.json` platform entries against their
 * published artifacts and `.sig` files.
 *
 * Pass `--require-remote` to turn a missing `SITE_BASE_URL` into a failure.
 * Use that form as the post-deploy gate so the GitHub release downloads,
 * checksums, and route checks cannot be skipped silently.
 */
import { access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'apps', 'web', 'dist');

const requiredFiles = [
  'index.html',
  'how-it-works/index.html',
  'models/index.html',
  'contribute/index.html',
  'download/index.html',
  'faq/index.html',
  'status/index.html',
  'docs/quickstart/index.html',
  'privacy/index.html',
  'terms/index.html',
  'security/index.html',
  '404.html',
];

// Caddy, Go's MIME table, and the host OS disagree on `.exe`; all of these are
// valid ways to label a Windows installer. An empty or missing type is not.
const installerContentTypes = new Set([
  'application/octet-stream',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/vnd.microsoft.portable-executable',
]);

// Caddy pins DMGs to `application/x-apple-diskimage`; accept octet-stream too
// so local static servers and older host MIME tables still pass.
const dmgContentTypes = new Set([
  'application/x-apple-diskimage',
  'application/octet-stream',
]);

const downloadArtifacts = [
  {
    path: 'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe',
    checksumPath:
      'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe.sha256',
    label: 'Windows installer (GitHub latest release)',
    contentTypes: installerContentTypes,
  },
  {
    path: 'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-arm64.dmg',
    checksumPath:
      'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-arm64.dmg.sha256',
    label: 'macOS arm64 DMG (GitHub latest release)',
    contentTypes: dmgContentTypes,
  },
  {
    path: 'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-x64.dmg',
    checksumPath:
      'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-x64.dmg.sha256',
    label: 'macOS x64 DMG (GitHub latest release)',
    contentTypes: dmgContentTypes,
  },
];

const knownFlags = new Set(['--require-remote']);
const unknownFlags = process.argv.slice(2).filter((arg) => !knownFlags.has(arg));
if (unknownFlags.length > 0) {
  console.error(`Unknown argument(s): ${unknownFlags.join(' ')}`);
  console.error('Usage: node scripts/smoke-site.mjs [--require-remote]');
  process.exit(1);
}
const requireRemote = process.argv.includes('--require-remote');

let failures = 0;

function pass(message) {
  console.log(`ok   ${message}`);
}

function fail(message) {
  failures += 1;
  console.error(`FAIL ${message}`);
}

async function checkArtifacts() {
  console.log(`Artifact check: ${path.relative(repoRoot, distDir)}`);

  for (const file of requiredFiles) {
    try {
      await access(path.join(distDir, file));
      pass(`artifact ${file}`);
    } catch {
      fail(`artifact missing: ${file}`);
    }
  }
}

function expectStatus(label, actual, expected) {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (allowed.includes(actual)) {
    pass(`${label}: ${actual}`);
    return true;
  }
  fail(`${label}: expected ${allowed.join(' or ')}, got ${actual}`);
  return false;
}

async function remoteRequest(base, pathname, init) {
  const response = await fetch(new URL(pathname, base), {
    redirect: 'manual',
    ...init,
  });
  return response;
}

// Download artifacts live on GitHub, not on the site host: fetch the absolute
// latest/download URLs as-is (never resolve them against SITE_BASE_URL) and
// follow GitHub's redirect to the release asset.
async function downloadRequest(url) {
  return fetch(url, { redirect: 'follow' });
}

async function expectCacheHeader(base, pathname, expected) {
  try {
    const response = await remoteRequest(base, pathname);
    const cacheControl = response.headers.get('cache-control') ?? '';
    if (response.status !== 200) {
      fail(`${pathname}: expected 200 for cache check, got ${response.status}`);
    } else if (!cacheControl.toLowerCase().includes(expected)) {
      fail(
        `${pathname}: Cache-Control expected ${expected} (${cacheControl || 'empty'})`,
      );
    } else {
      pass(`${pathname}: Cache-Control ${cacheControl}`);
    }
  } catch (error) {
    fail(`${pathname}: cache check request failed (${error.message})`);
  }
}

async function checkSecurityHeaders(base) {
  console.log('\nSecurity headers: /');
  const required = [
    ['x-content-type-options', 'nosniff'],
    ['referrer-policy', 'strict-origin-when-cross-origin'],
    ['permissions-policy', 'camera=(), microphone=(), geolocation=()'],
  ];

  try {
    const response = await remoteRequest(base, '/');
    if (response.status !== 200) {
      fail(`/ security headers: expected 200, got ${response.status}`);
      return;
    }

    for (const [name, expected] of required) {
      const actual = response.headers.get(name);
      if (!actual) {
        fail(`/: missing ${name}`);
      } else if (
        actual.replace(/\s+/g, ' ').trim().toLowerCase() !==
        expected.toLowerCase()
      ) {
        fail(`/: ${name} expected ${expected}, got ${actual}`);
      } else {
        pass(`${name}: ${actual}`);
      }
    }

    // Local Caddy over plain HTTP may omit HSTS. When present, require a
    // positive max-age; production TLS must set the header from the snippet.
    const hsts = response.headers.get('strict-transport-security');
    if (hsts === null) {
      console.log(
        'note Strict-Transport-Security absent; Caddy may omit HSTS on plain HTTP. Production TLS must send it.',
      );
    } else if (!/max-age=\d+/i.test(hsts)) {
      fail(`/: Strict-Transport-Security missing max-age (${hsts})`);
    } else {
      pass(`strict-transport-security: ${hsts}`);
    }
  } catch (error) {
    fail(`/ security headers: request failed (${error.message})`);
  }
}

async function hashResponseBody(response) {
  const hash = createHash('sha256');
  let bytes = 0;

  // Stream the body so a ~30 MB installer is never buffered whole.
  if (response.body) {
    for await (const chunk of response.body) {
      hash.update(chunk);
      bytes += chunk.byteLength;
    }
  }

  return { digest: hash.digest('hex'), bytes };
}

function firstSha256(body) {
  const match = body.match(/[a-f0-9]{64}/i);
  return match ? match[0].toLowerCase() : null;
}

async function checkDownloadArtifact(artifact) {
  let servedDigest = null;
  try {
    const response = await downloadRequest(artifact.path);
    const contentType = (response.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    if (response.status !== 200) {
      fail(`${artifact.path}: expected 200, got ${response.status}`);
    } else {
      const { digest, bytes } = await hashResponseBody(response);
      servedDigest = digest;

      if (!artifact.contentTypes.has(contentType)) {
        fail(
          `${artifact.path}: expected ${[...artifact.contentTypes].join(' or ')}, got ${contentType || 'empty'}`,
        );
      } else if (bytes === 0) {
        fail(`${artifact.path}: ${artifact.label} body is empty or unreadable`);
      } else {
        pass(
          `${artifact.path}: 200, non-empty ${contentType}, sha256 ${digest}`,
        );
      }
    }
  } catch (error) {
    fail(`${artifact.path}: request failed (${error.message})`);
  }

  const checksumPath = artifact.checksumPath;
  try {
    const response = await downloadRequest(checksumPath);
    if (response.status !== 200) {
      fail(`${checksumPath}: expected 200, got ${response.status}`);
    } else {
      const publishedDigest = firstSha256(await response.text());
      if (!publishedDigest) {
        fail(`${checksumPath}: body does not contain a 64-hex SHA-256 digest`);
      } else if (servedDigest === null) {
        fail(
          `${checksumPath}: cannot compare the published checksum because the ${artifact.label} check failed`,
        );
      } else if (servedDigest !== publishedDigest) {
        fail(
          `${checksumPath}: served ${artifact.label} SHA-256 ${servedDigest} does not match the published ${publishedDigest}`,
        );
      } else {
        pass(
          `${checksumPath}: 200, checksum matches the served ${artifact.label}`,
        );
      }
    }
  } catch (error) {
    fail(`${checksumPath}: request failed (${error.message})`);
  }
}

async function checkDownloadArtifacts() {
  console.log('\nDownload artifacts (GitHub latest release):');
  for (const artifact of downloadArtifacts) {
    await checkDownloadArtifact(artifact);
  }
}

const updatePlatforms = ['windows-x86_64', 'darwin-aarch64', 'darwin-x86_64'];

async function checkUpdates(base) {
  console.log('\nUpdate manifest:');
  const updatesPrefix = `${base.href.replace(/\/+$/, '')}/updates/`;

  let manifest;
  try {
    const response = await remoteRequest(base, '/updates/latest.json');
    if (response.status !== 200) {
      fail(`/updates/latest.json: expected 200, got ${response.status}`);
      return;
    }
    try {
      manifest = await response.json();
    } catch {
      fail('/updates/latest.json: body is not valid JSON');
      return;
    }
    pass('/updates/latest.json: 200');
    const manifestCache = response.headers.get('cache-control') ?? '';
    if (!manifestCache.toLowerCase().includes('no-cache')) {
      fail(
        `/updates/latest.json: Cache-Control expected no-cache (${manifestCache || 'empty'})`,
      );
    } else {
      pass(`/updates/latest.json: Cache-Control ${manifestCache}`);
    }
  } catch (error) {
    fail(`/updates/latest.json: request failed (${error.message})`);
    return;
  }

  if (
    !manifest ||
    typeof manifest.version !== 'string' ||
    manifest.version.trim().length === 0
  ) {
    fail('/updates/latest.json: version is missing or empty');
  } else {
    pass(`/updates/latest.json: version ${manifest.version}`);
  }

  const platforms =
    manifest && typeof manifest.platforms === 'object' && manifest.platforms !== null
      ? manifest.platforms
      : {};
  const platformKeys = Object.keys(platforms).sort();
  const expectedKeys = [...updatePlatforms].sort();
  if (JSON.stringify(platformKeys) !== JSON.stringify(expectedKeys)) {
    fail(
      `/updates/latest.json: platforms expected exactly ${expectedKeys.join(', ')}, got ${platformKeys.join(', ') || 'none'}`,
    );
  }

  for (const platform of updatePlatforms) {
    const entry = platforms[platform];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const label = `/updates/latest.json ${platform}`;

    if (typeof entry.signature !== 'string' || entry.signature.trim().length === 0) {
      fail(`${label}: signature is missing or empty`);
    }
    if (typeof entry.url !== 'string' || !entry.url.startsWith(updatesPrefix)) {
      fail(`${label}: url expected under ${updatesPrefix}, got ${entry.url ?? 'missing'}`);
      continue;
    }
    pass(`${label}: url ${entry.url}`);

    try {
      const response = await remoteRequest(base, entry.url);
      if (response.status !== 200) {
        fail(`${entry.url}: expected 200, got ${response.status}`);
      } else {
        const { bytes } = await hashResponseBody(response);
        if (bytes === 0) {
          fail(`${entry.url}: body is empty`);
        } else {
          pass(`${entry.url}: 200, non-empty (${bytes} bytes)`);
        }
      }
    } catch (error) {
      fail(`${entry.url}: request failed (${error.message})`);
    }

    const sigUrl = `${entry.url}.sig`;
    try {
      const response = await remoteRequest(base, sigUrl);
      if (response.status !== 200) {
        fail(`${sigUrl}: expected 200, got ${response.status}`);
      } else {
        const publishedSignature = (await response.text()).trim();
        if (
          typeof entry.signature === 'string' &&
          publishedSignature.length > 0 &&
          publishedSignature === entry.signature.trim()
        ) {
          pass(`${sigUrl}: 200, signature matches the manifest`);
        } else {
          fail(`${sigUrl}: published signature does not match the manifest signature`);
        }
      }
    } catch (error) {
      fail(`${sigUrl}: request failed (${error.message})`);
    }
  }
}

async function checkRemote(baseUrl) {
  const base = new URL(baseUrl);
  console.log(`\nRemote check: ${base.href}`);

  const routes = [
    { path: '/', expected: 200 },
    { path: '/download', expected: 200 },
    { path: '/status', expected: 200 },
    { path: '/docs/quickstart', expected: 200 },
    { path: '/v1/public/status', expected: [200, 503] },
    { path: '/health', expected: 200 },
    { path: '/not-a-page', expected: 404 },
  ];

  for (const route of routes) {
    try {
      const response = await remoteRequest(base, route.path);
      expectStatus(route.path, response.status, route.expected);
    } catch (error) {
      fail(`${route.path}: request failed (${error.message})`);
    }
  }

  await checkDownloadArtifacts();
  await checkUpdates(base);
  await checkSecurityHeaders(base);

  for (const pathname of ['/', '/status', '/docs/quickstart']) {
    await expectCacheHeader(base, pathname, 'no-cache');
  }

  try {
    const response = await remoteRequest(base, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'lfm3',
        messages: [{ role: 'user', content: 'smoke test' }],
      }),
    });
    expectStatus('/v1/chat/completions without a key', response.status, 401);
  } catch (error) {
    fail(`/v1/chat/completions without a key: request failed (${error.message})`);
  }

  try {
    const index = await readFile(path.join(distDir, 'index.html'), 'utf8');
    const match = index.match(/(?:href|src)="(\/_astro\/[^"]+\.(?:css|js))"/);
    if (!match) {
      fail('no _astro asset referenced from index.html');
      return;
    }

    const assetPath = match[1];
    const response = await remoteRequest(base, assetPath);
    const cacheControl = response.headers.get('cache-control') ?? '';
    if (response.status !== 200) {
      fail(`${assetPath}: expected 200, got ${response.status}`);
    } else if (!cacheControl.includes('immutable')) {
      fail(`${assetPath}: Cache-Control missing immutable (${cacheControl || 'empty'})`);
    } else {
      pass(`${assetPath}: 200 with immutable cache`);
    }
  } catch (error) {
    fail(`asset check failed (${error.message})`);
  }
}

const siteBaseUrl = process.env.SITE_BASE_URL;

if (!siteBaseUrl && requireRemote) {
  console.error(
    'FAIL --require-remote was set but SITE_BASE_URL is unset. The GitHub release installer, checksum, route, and cache checks cannot run.',
  );
  process.exit(1);
}

await checkArtifacts();

if (siteBaseUrl) {
  await checkRemote(siteBaseUrl);
} else {
  console.log('\nRemote check skipped: set SITE_BASE_URL to smoke a running server.');
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}

console.log('\nAll checks passed.');
