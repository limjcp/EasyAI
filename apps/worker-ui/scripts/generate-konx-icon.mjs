#!/usr/bin/env node
/**
 * Render the KONX app icon source (1024x1024 PNG) from the website rail/signal
 * mark. Run `pnpm --filter @easyai/worker-ui icon` for the PNG source, then
 * `pnpm --filter @easyai/worker-ui exec tauri icon src-tauri/icons/konx-source.png`
 * to regenerate the platform icon set.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const outputPath = resolve(here, '../src-tauri/icons/konx-source.png');

// Geometry mirrors apps/web/src/components/Logo.astro (24x24 rail/signal mark).
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 24 24">
  <rect width="24" height="24" rx="4" fill="#f7f7f5"/>
  <path d="M4 3v18" stroke="#1c1c1a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 7h10" stroke="#1f6f4a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 12h16" stroke="#1c1c1a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 17h12" stroke="#1f6f4a" stroke-width="2" stroke-linecap="round"/>
  <circle cx="18" cy="12" r="2" fill="#1f6f4a"/>
</svg>`;

await mkdir(dirname(outputPath), { recursive: true });

await sharp(Buffer.from(svg))
  .resize(1024, 1024)
  .png()
  .toFile(outputPath);

console.log(`Wrote ${outputPath}`);
