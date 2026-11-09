#!/usr/bin/env node
/**
 * Public site smoke test.
 *
 * Always checks that every required static route exists in `apps/web/dist`.
 * When `SITE_BASE_URL` is set, also checks the routes through a running
 * server (Caddy or an equivalent local static server) and verifies the
 * unauthenticated API and cache behavior.
 */
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'apps', 'web', 'dist');

const requiredFiles = [
  'index.html',
  'how-it-works/index.html',
  'models/index.html',
  'contribute/index.html',
  'faq/index.html',
  'status/index.html',
  'docs/quickstart/index.html',
  'privacy/index.html',
  'terms/index.html',
  'security/index.html',
  '404.html',
];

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

async function checkRemote(baseUrl) {
  const base = new URL(baseUrl);
  console.log(`\nRemote check: ${base.href}`);

  const routes = [
    { path: '/', expected: 200 },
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

await checkArtifacts();

if (process.env.SITE_BASE_URL) {
  await checkRemote(process.env.SITE_BASE_URL);
} else {
  console.log('\nRemote check skipped: set SITE_BASE_URL to smoke a running server.');
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}

console.log('\nAll checks passed.');
