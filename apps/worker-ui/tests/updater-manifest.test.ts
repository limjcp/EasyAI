import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'scripts',
  'generate-updates-manifest.mjs',
);

const VERSION = '0.1.1';
const PINNED = {
  windows: `KONX-Worker-${VERSION}-x64-setup.exe`,
  arm64: `KONX-Worker-${VERSION}-arm64.app.tar.gz`,
  x64: `KONX-Worker-${VERSION}-x64.app.tar.gz`,
} as const;

interface DummyInputs {
  dir: string;
  outDir: string;
  windowsExe: string;
  windowsSig: string;
  arm64Tar: string;
  arm64Sig: string;
  x64Tar: string;
  x64Sig: string;
}

function writeDummies(): DummyInputs {
  const dir = mkdtempSync(path.join(tmpdir(), 'konx-updater-manifest-'));
  const outDir = path.join(dir, 'out');
  const write = (name: string, contents: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, contents);
    return file;
  };
  return {
    dir,
    outDir,
    windowsExe: write('windows.exe', 'windows-exe-bytes'),
    windowsSig: write('windows.exe.sig', 'windows-sig\n'),
    arm64Tar: write('arm64.tar.gz', 'arm64-tar-bytes'),
    arm64Sig: write('arm64.tar.gz.sig', 'arm64-sig'),
    x64Tar: write('x64.tar.gz', 'x64-tar-bytes'),
    x64Sig: write('x64.tar.gz.sig', 'x64-sig'),
  };
}

async function runGenerator(inputs: DummyInputs): Promise<{
  stdout: string;
  stderr: string;
}> {
  return execFileAsync(process.execPath, [
    SCRIPT,
    '--version',
    VERSION,
    '--notes',
    'Test release notes.',
    '--windows-exe',
    inputs.windowsExe,
    '--windows-sig',
    inputs.windowsSig,
    '--arm64-tar',
    inputs.arm64Tar,
    '--arm64-sig',
    inputs.arm64Sig,
    '--x64-tar',
    inputs.x64Tar,
    '--x64-sig',
    inputs.x64Sig,
    '--out-dir',
    inputs.outDir,
  ]);
}

describe('generate-updates-manifest', () => {
  it(
    'writes a well-formed latest.json and pinned artifacts with .sig copies',
    async () => {
      const inputs = writeDummies();
      await runGenerator(inputs);

      const manifestPath = path.join(inputs.outDir, 'latest.json');
      expect(existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        version: string;
        notes: string;
        pub_date: string;
        platforms: Record<
          string,
          { signature: string; url: string }
        >;
      };

      expect(manifest.version).toBe(VERSION);
      expect(manifest.notes).toBe('Test release notes.');
      expect(Number.isNaN(Date.parse(manifest.pub_date))).toBe(false);
      expect(Object.keys(manifest.platforms).sort()).toEqual([
        'darwin-aarch64',
        'darwin-x86_64',
        'windows-x86_64',
      ]);

      expect(manifest.platforms['windows-x86_64'].signature).toBe(
        'windows-sig',
      );
      expect(manifest.platforms['darwin-aarch64'].signature).toBe('arm64-sig');
      expect(manifest.platforms['darwin-x86_64'].signature).toBe('x64-sig');

      expect(manifest.platforms['windows-x86_64'].url).toBe(
        `https://konx.ai/updates/${PINNED.windows}`,
      );
      expect(manifest.platforms['darwin-aarch64'].url).toBe(
        `https://konx.ai/updates/${PINNED.arm64}`,
      );
      expect(manifest.platforms['darwin-x86_64'].url).toBe(
        `https://konx.ai/updates/${PINNED.x64}`,
      );

      const expectedFiles: Array<[string, string]> = [
        [PINNED.windows, 'windows-exe-bytes'],
        [`${PINNED.windows}.sig`, 'windows-sig\n'],
        [PINNED.arm64, 'arm64-tar-bytes'],
        [`${PINNED.arm64}.sig`, 'arm64-sig'],
        [PINNED.x64, 'x64-tar-bytes'],
        [`${PINNED.x64}.sig`, 'x64-sig'],
      ];
      for (const [name, contents] of expectedFiles) {
        const file = path.join(inputs.outDir, name);
        expect(existsSync(file), name).toBe(true);
        expect(readFileSync(file, 'utf8'), name).toBe(contents);
      }
    },
    15_000,
  );

  it(
    'refuses to overwrite a pinned artifact with different bytes',
    async () => {
      const inputs = writeDummies();
      await runGenerator(inputs);

      // Tamper with the source exe and re-run against the same out-dir.
      writeFileSync(inputs.windowsExe, 'tampered-windows-exe-bytes');

      await expect(runGenerator(inputs)).rejects.toThrow();

      // The originally pinned bytes must be untouched.
      const pinned = path.join(inputs.outDir, PINNED.windows);
      expect(readFileSync(pinned, 'utf8')).toBe('windows-exe-bytes');
    },
    15_000,
  );
});
