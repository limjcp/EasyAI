#!/usr/bin/env node
/**
 * Render the KONX app icon source (1024x1024 SVG + PNG) from the compact
 * hexagon K identity mark. Run `pnpm --filter @easyai/worker-ui icon` for the
 * source, then
 * `pnpm --filter @easyai/worker-ui exec tauri icon src-tauri/icons/konx-source.png`
 * to regenerate the platform icon set.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const svgOutputPath = resolve(here, '../src-tauri/icons/konx-source.svg');
const pngOutputPath = resolve(here, '../src-tauri/icons/konx-source.png');

// The compact mark is a Void Black badge, a cyan→violet hexagon edge, a thick
// white K, and two vertex nodes. The K stays legible down to 16px; the edge
// and nodes carry the network signal at larger sizes.
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="konx-edge" x1="190" y1="140" x2="834" y2="884" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#00F0FF"/>
      <stop offset="1" stop-color="#7B5CFF"/>
    </linearGradient>
    <radialGradient id="konx-glow" cx="0" cy="0" r="1" gradientTransform="translate(748 208) rotate(128) scale(620 470)" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#7B5CFF" stop-opacity="0.34"/>
      <stop offset="1" stop-color="#7B5CFF" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1024" height="1024" rx="224" fill="#05080C"/>
  <rect width="1024" height="1024" rx="224" fill="url(#konx-glow)"/>
  <path d="M512 140 834 326v372L512 884 190 698V326Z" fill="#071018" stroke="url(#konx-edge)" stroke-width="34" stroke-linejoin="round"/>
  <path d="M358 296v432" stroke="#FFFFFF" stroke-width="106" stroke-linecap="round"/>
  <path d="m388 512 236-178M388 512l236 178" stroke="#FFFFFF" stroke-width="106" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="834" cy="326" r="42" fill="#00F0FF"/>
  <circle cx="834" cy="698" r="42" fill="#7B5CFF"/>
</svg>`;

await mkdir(dirname(pngOutputPath), { recursive: true });
await writeFile(svgOutputPath, `${svg}\n`, 'utf8');

await sharp(Buffer.from(svg))
  .resize(1024, 1024)
  .png()
  .toFile(pngOutputPath);

console.log(`Wrote ${svgOutputPath}`);
console.log(`Wrote ${pngOutputPath}`);
