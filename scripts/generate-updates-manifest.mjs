#!/usr/bin/env node
/**
 * Generates the Tauri updater manifest and the version-pinned artifacts it
 * points at.
 *
 * Copies each selected build artifact and its exact sibling `.sig` into
 * `--out-dir` under version-pinned, URL-safe names, then writes
 * `latest.json` from those files:
 *
 *   KONX-Worker-<version>-x64-setup.exe        (windows-x86_64)
 *   KONX-Worker-<version>-arm64.app.tar.gz     (darwin-aarch64)
 *   KONX-Worker-<version>-x64.app.tar.gz       (darwin-x86_64)
 *
 * A published pinned artifact must never be overwritten with different
 * bytes: a client mid-download must receive exactly the bytes its signature
 * was made over. If a destination already exists with a different SHA-256,
 * this script fails before copying anything. Identical bytes are fine
 * (idempotent re-runs of the publish step).
 *
 * Usage:
 *   node scripts/generate-updates-manifest.mjs \
 *     --version X.Y.Z --notes "..." \
 *     --windows-exe <path> --windows-sig <path> \
 *     --arm64-tar <path> --arm64-sig <path> \
 *     --x64-tar <path> --x64-sig <path> \
 *     --out-dir <dir>
 */

import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';

const REQUIRED_FLAGS = [
  'version',
  'windows-exe',
  'windows-sig',
  'arm64-tar',
  'arm64-sig',
  'x64-tar',
  'x64-sig',
  'out-dir',
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const name = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for --${name}`);
    }
    args[name] = value;
    i += 1;
  }
  return args;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function requireFile(file, flag) {
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new Error(`missing input for --${flag}: ${file}`);
  }
  if (!info.isFile()) {
    throw new Error(`input for --${flag} is not a file: ${file}`);
  }
  return info;
}

async function readSignature(file, flag) {
  const info = await requireFile(file, flag);
  if (info.size === 0) {
    throw new Error(`signature file is empty for --${flag}: ${file}`);
  }
  const signature = (await readFile(file, 'utf8')).trim();
  if (signature.length === 0) {
    throw new Error(`signature file is empty for --${flag}: ${file}`);
  }
  return signature;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/generate-updates-manifest.mjs --version X.Y.Z --notes "..." ' +
        '--windows-exe <path> --windows-sig <path> --arm64-tar <path> --arm64-sig <path> ' +
        '--x64-tar <path> --x64-sig <path> --out-dir <dir>',
    );
    return;
  }

  for (const flag of REQUIRED_FLAGS) {
    if (!args[flag]) {
      throw new Error(`missing required flag --${flag}`);
    }
  }

  const version = args.version;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) {
    throw new Error(`invalid --version: ${version}`);
  }
  const notes = args.notes ?? '';
  const outDir = path.resolve(args['out-dir']);
  const updatesBase = 'https://konx.ai/updates';

  const pinned = {
    windows: `KONX-Worker-${version}-x64-setup.exe`,
    arm64: `KONX-Worker-${version}-arm64.app.tar.gz`,
    x64: `KONX-Worker-${version}-x64.app.tar.gz`,
  };

  // Every input must exist and every signature must be non-empty before
  // anything is copied.
  const signatures = {
    windows: await readSignature(args['windows-sig'], 'windows-sig'),
    arm64: await readSignature(args['arm64-sig'], 'arm64-sig'),
    x64: await readSignature(args['x64-sig'], 'x64-sig'),
  };
  await requireFile(args['windows-exe'], 'windows-exe');
  await requireFile(args['arm64-tar'], 'arm64-tar');
  await requireFile(args['x64-tar'], 'x64-tar');

  const copies = [
    { platform: 'windows-x86_64', src: args['windows-exe'], destName: pinned.windows },
    { platform: null, src: args['windows-sig'], destName: `${pinned.windows}.sig` },
    { platform: 'darwin-aarch64', src: args['arm64-tar'], destName: pinned.arm64 },
    { platform: null, src: args['arm64-sig'], destName: `${pinned.arm64}.sig` },
    { platform: 'darwin-x86_64', src: args['x64-tar'], destName: pinned.x64 },
    { platform: null, src: args['x64-sig'], destName: `${pinned.x64}.sig` },
  ].map((entry) => ({
    ...entry,
    src: path.resolve(entry.src),
    dest: path.join(outDir, entry.destName),
  }));

  await mkdir(outDir, { recursive: true });

  // Overwrite guard: check every destination before copying any of them, so
  // a refused run leaves the published directory untouched.
  for (const entry of copies) {
    if (entry.src === entry.dest) {
      continue;
    }
    if (await exists(entry.dest)) {
      const [srcHash, destHash] = await Promise.all([
        sha256(entry.src),
        sha256(entry.dest),
      ]);
      if (srcHash !== destHash) {
        throw new Error(
          `refusing to overwrite existing pinned artifact with different bytes: ${entry.dest} ` +
            `(source ${entry.src} sha256 ${srcHash}, existing sha256 ${destHash})`,
        );
      }
    }
  }

  for (const entry of copies) {
    if (entry.src !== entry.dest) {
      await copyFile(entry.src, entry.dest);
    }
  }

  const manifest = {
    version,
    notes,
    pub_date: new Date().toISOString(),
    platforms: {
      'windows-x86_64': {
        signature: signatures.windows,
        url: `${updatesBase}/${pinned.windows}`,
      },
      'darwin-aarch64': {
        signature: signatures.arm64,
        url: `${updatesBase}/${pinned.arm64}`,
      },
      'darwin-x86_64': {
        signature: signatures.x64,
        url: `${updatesBase}/${pinned.x64}`,
      },
    },
  };

  const manifestPath = path.join(outDir, 'latest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[generate-updates-manifest] wrote ${manifestPath}`);
  for (const entry of copies) {
    console.log(`[generate-updates-manifest] ${entry.src} -> ${entry.dest}`);
  }
}

main().catch((error) => {
  console.error(
    `[generate-updates-manifest] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
