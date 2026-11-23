#!/usr/bin/env node
/**
 * Builds the single-file EasyAI worker sidecar (native worker app, Task 6).
 *
 * Why Node SEA and not pkg/nexe/Bun:
 * - pkg (Vercel) is archived; its maintained fork targets older Node bases and
 *   has partial ESM support. nexe is effectively unmaintained.
 * - Bun's `--compile` embeds Bun, not Node, so process/signal/stdin semantics
 *   would no longer be identical to the `apps/worker` runtime we test.
 * - Node's official Single Executable Application support embeds the exact
 *   `node.exe` already used by the tests (Node 20+ behaviour by construction),
 *   needs no admin rights, and keeps every built-in module (`node:http`,
 *   `node:crypto`, `node:fs`) as the real implementation.
 *
 * Pipeline: esbuild bundles `apps/worker/src/sidecar.ts` to CommonJS, then the
 * bundle becomes a SEA blob injected into a copy of `process.execPath` with
 * `postject`. Output names match Tauri's `externalBin` target-triple lookup:
 * Windows writes the GNU/MSVC x64 pair (same bytes); macOS writes the single
 * triple matching the build host's arch (`aarch64-apple-darwin` or
 * `x86_64-apple-darwin`) with no extension. macOS needs the Node signature
 * stripped before injection, a `NODE_SEA` Mach-O segment, no code cache, and
 * an ad-hoc signature afterwards; Tauri re-signs the bundled copy.
 *
 * Output (gitignored): apps/worker-ui/src-tauri/binaries/
 */

import { execFileSync } from 'node:child_process';
import { chmod, copyFile, link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_UI = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WORKER_UI, '..', '..');
const WORKER_ENTRY = path.join(REPO_ROOT, 'apps', 'worker', 'src', 'sidecar.ts');
const OUT_DIR = path.join(WORKER_UI, 'src-tauri', 'binaries');
const BUILD_DIR = path.join(WORKER_UI, '.sidecar-build');
const BUNDLE = path.join(BUILD_DIR, 'easyai-worker.cjs');
const SEA_CONFIG = path.join(BUILD_DIR, 'sea-config.json');
const SEA_BLOB = path.join(BUILD_DIR, 'easyai-worker.blob');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
/** Tauri resolves `externalBin: ["binaries/easyai-worker"]` with this suffix. */
const WINDOWS_TRIPLES = ['x86_64-pc-windows-gnu', 'x86_64-pc-windows-msvc'];
/** Tauri strips the triple when bundling: `Contents/MacOS/easyai-worker`. */
const MACOS_TRIPLES = {
  arm64: 'aarch64-apple-darwin',
  x64: 'x86_64-apple-darwin',
};

function fail(message) {
  console.error(`[bundle-sidecar] ${message}`);
  process.exit(1);
}

/**
 * A SEA executable embeds the host `node` binary, so the sidecar can only be
 * built for the machine it runs on. Tauri's per-arch macOS builds therefore
 * each run this script on their own runner (no universal sidecar in this
 * slice).
 */
function packagingPlan() {
  if (process.platform === 'win32') {
    if (process.arch !== 'x64') {
      fail(`Windows packaging supports x64 only; host is ${process.platform}/${process.arch}`);
    }
    return {
      triples: WINDOWS_TRIPLES,
      extension: '.exe',
      macho: false,
      useCodeCache: true,
    };
  }
  if (process.platform === 'darwin') {
    const triple = MACOS_TRIPLES[process.arch];
    if (!triple) {
      fail(
        `macOS packaging supports arm64 and x64 only; host is ${process.platform}/${process.arch}`,
      );
    }
    return {
      triples: [triple],
      extension: '',
      macho: true,
      useCodeCache: false,
    };
  }
  fail(
    `this script packages Windows x64 and macOS arm64/x64 only; host is ${process.platform}/${process.arch}`,
  );
}

async function linkOrCopy(source, destination) {
  await rm(destination, { force: true });
  try {
    await link(source, destination);
  } catch {
    await copyFile(source, destination);
  }
}

/** Runs the produced executable's no-credential path as a packaging smoke test. */
function smokeTest(executable) {
  const dataDir = path.join(BUILD_DIR, 'smoke-data');
  const env = { ...process.env };
  delete env.ENROLL_TOKEN;
  delete env.SIDECAR_STATUS_TOKEN;
  delete env.SIDECAR_CONTROL_STDIN;
  env.DEVICE_KEY_PATH = path.join(dataDir, 'device-key.json');
  env.BACKEND = 'canned';
  env.CONTROL_PLANE_URL = 'http://127.0.0.1:9';

  let output = '';
  try {
    execFileSync(executable, [], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  if (!output.includes('ENROLL_TOKEN or RECOVERY_CODE is required for the first run')) {
    fail(
      `packaged sidecar smoke test failed: expected the first-run credential error, got:\n${output}`,
    );
  }
  return output.trim().split(/\r?\n/).at(-1) ?? '';
}

async function main() {
  const plan = packagingPlan();
  if (!existsSync(WORKER_ENTRY)) {
    fail(`worker entry not found: ${WORKER_ENTRY}`);
  }

  await rm(BUILD_DIR, { recursive: true, force: true });
  await mkdir(BUILD_DIR, { recursive: true });
  await mkdir(OUT_DIR, { recursive: true });

  console.log('[bundle-sidecar] bundling the worker with esbuild...');
  await build({
    entryPoints: [WORKER_ENTRY],
    absWorkingDir: REPO_ROOT,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: BUNDLE,
    logLevel: 'warning',
    legalComments: 'none',
    sourcemap: false,
    // The CLI entrypoint guard compares import.meta.url with argv[1]; a bundled
    // executable has no source URL. `src/sidecar.ts` calls runMain() directly,
    // so this value only has to be stable and never equal to an exe path.
    define: { 'import.meta.url': '"file:///easyai-worker.cjs"' },
  });

  console.log('[bundle-sidecar] generating the SEA blob...');
  await writeFile(
    SEA_CONFIG,
    JSON.stringify(
      {
        main: BUNDLE,
        output: SEA_BLOB,
        disableExperimentalSEAWarning: true,
        // Node's SEA code cache is not supported for Mach-O binaries in this
        // pipeline; Windows keeps the cache for a smaller startup cost.
        useCodeCache: plan.useCodeCache,
        useSnapshot: false,
      },
      null,
      2,
    ),
  );
  execFileSync(process.execPath, ['--experimental-sea-config', SEA_CONFIG], {
    stdio: 'inherit',
    cwd: BUILD_DIR,
  });

  const injected = path.join(BUILD_DIR, `easyai-worker-base${plan.extension}`);
  await copyFile(process.execPath, injected);
  if (plan.macho) {
    console.log('[bundle-sidecar] removing the copied Node signature before injection...');
    // Official macOS Node binaries are signed; postject cannot add a segment to
    // a signed Mach-O. Tauri re-signs the bundled sidecar with the app.
    execFileSync('codesign', ['--remove-signature', injected], { stdio: 'inherit' });
  }
  console.log('[bundle-sidecar] injecting the blob into a node copy...');
  // `postject` prints "The signature seems corrupted!" on stderr: copying and
  // modifying node.exe invalidates Node's Authenticode signature. That is
  // expected for an unsigned, locally built sidecar (the installer is also
  // unsigned; Windows SmartScreen is documented in the README).
  await inject(injected, 'NODE_SEA_BLOB', await readFile(SEA_BLOB), {
    sentinelFuse: SEA_FUSE,
    ...(plan.macho ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (plan.macho) {
    console.log('[bundle-sidecar] ad-hoc signing the injected sidecar...');
    // Tauri replaces this ad-hoc signature when it signs the .app with the
    // Developer ID certificate; a local `tauri build` also needs a valid
    // signature for the smoke test to run the binary.
    execFileSync('codesign', ['--sign', '-', '--force', injected], { stdio: 'inherit' });
  }

  const outputs = [];
  for (const triple of plan.triples) {
    const destination = path.join(OUT_DIR, `easyai-worker-${triple}${plan.extension}`);
    await linkOrCopy(injected, destination);
    outputs.push(destination);
  }
  if (plan.macho) {
    for (const output of outputs) {
      await chmod(output, 0o755);
    }
  }

  const size = (await readFile(injected)).length;
  console.log(
    `[bundle-sidecar] built ${outputs.map((file) => path.basename(file)).join(', ')} ` +
      `(${(size / 1024 / 1024).toFixed(1)} MiB, bundled from Node ${process.version})`,
  );

  console.log('[bundle-sidecar] smoke-testing the packaged executable...');
  const lastLine = smokeTest(outputs[0]);
  console.log(`[bundle-sidecar] smoke test passed: ${lastLine}`);
}

main().catch((error) => {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
});
