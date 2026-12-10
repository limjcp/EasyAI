#!/usr/bin/env node
/**
 * Gives the Tauri NSIS artifact the documented name (KONX Worker, Task 7).
 *
 * Tauri names installers `<productName>_<version>_<arch>-setup.exe`. The plan,
 * download page, and READMEs refer to the deliverable as
 * `KONX-Worker-Setup.exe`, so this script copies (does not move) the newest
 * matching NSIS setup binary to that name and prints both paths. Only files
 * that start with the configured `productName` are candidates, so a dirty
 * `target/` with an older EasyAI build cannot be published by mistake. The
 * installer itself is unchanged; only the artifact name the operator hands out
 * or publishes is fixed.
 */

import { copyFile, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(HERE, '..', 'src-tauri', 'tauri.conf.json');
const NSIS_DIR = path.resolve(
  HERE,
  '..',
  'src-tauri',
  'target',
  'release',
  'bundle',
  'nsis',
);

async function main() {
  const config = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  const productName = config?.productName;
  if (typeof productName !== 'string' || productName.length === 0) {
    throw new Error(`no productName in ${CONFIG_PATH}`);
  }
  const prefix = `${productName}_`;

  const entries = await readdir(NSIS_DIR).catch(() => []);
  const candidates = [];
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.toLowerCase().endsWith('-setup.exe')) {
      continue;
    }
    const file = path.join(NSIS_DIR, name);
    candidates.push({ file, mtime: (await stat(file)).mtimeMs });
  }
  candidates.sort((left, right) => right.mtime - left.mtime);
  const newest = candidates[0];
  if (!newest) {
    console.error(
      `[name-installer] no ${productName} NSIS setup executable under ${NSIS_DIR}; ` +
        'refusing to pick a stale build',
    );
    process.exit(1);
  }

  const destination = path.join(NSIS_DIR, 'KONX-Worker-Setup.exe');
  if (newest.file !== destination) {
    await copyFile(newest.file, destination);
  }
  console.log(`[name-installer] installer: ${newest.file}`);
  console.log(`[name-installer] documented name: ${destination}`);

  // Release builds (tauri.updater.release.conf.json) also emit the updater
  // signature next to the versioned installer. Pair it with the stable name
  // so the publish step can upload exe + .sig together. Ordinary builds
  // produce no .sig; skip silently in that case.
  const signatureSource = `${newest.file}.sig`;
  const signatureDestination = `${destination}.sig`;
  try {
    await stat(signatureSource);
  } catch {
    return;
  }
  if (signatureSource !== signatureDestination) {
    await copyFile(signatureSource, signatureDestination);
  }
  console.log(`[name-installer] signature: ${signatureSource}`);
  console.log(`[name-installer] documented signature name: ${signatureDestination}`);
}

main().catch((error) => {
  console.error(
    `[name-installer] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
