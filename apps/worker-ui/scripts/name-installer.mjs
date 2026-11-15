#!/usr/bin/env node
/**
 * Gives the Tauri NSIS artifact the documented name (native worker app, Task 6).
 *
 * Tauri names installers `<productName>_<version>_<arch>-setup.exe`. The plan,
 * download page, and READMEs refer to the deliverable as
 * `EasyAI-Worker-Setup.exe`, so this script copies (does not move) the newest
 * NSIS setup binary to that name and prints both paths. The installer itself is
 * unchanged; only the artifact name the operator hands out or publishes is
 * fixed.
 */

import { copyFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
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
  const entries = await readdir(NSIS_DIR).catch(() => []);
  const candidates = [];
  for (const name of entries) {
    if (!name.toLowerCase().endsWith('-setup.exe')) {
      continue;
    }
    const file = path.join(NSIS_DIR, name);
    candidates.push({ file, mtime: (await stat(file)).mtimeMs });
  }
  candidates.sort((left, right) => right.mtime - left.mtime);
  const newest = candidates[0];
  if (!newest) {
    console.error(`[name-installer] no NSIS setup executable under ${NSIS_DIR}`);
    process.exit(1);
  }

  const destination = path.join(NSIS_DIR, 'EasyAI-Worker-Setup.exe');
  if (newest.file !== destination) {
    await copyFile(newest.file, destination);
  }
  console.log(`[name-installer] installer: ${newest.file}`);
  console.log(`[name-installer] documented name: ${destination}`);
}

main().catch((error) => {
  console.error(
    `[name-installer] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
