import { invoke } from '@tauri-apps/api/core';
import './styles.css';

/**
 * Task 4 placeholder: the shell only shows where app data lives. Task 5
 * replaces this file with the enroll/policy/status/diagnostics screens and
 * consumes the core commands (`spawnSidecar`, `killSidecar`, `sidecarStatus`,
 * `pauseSidecar`, `resumeSidecar`, `coreStatus`, `dataDir`, `loadPolicy`,
 * `savePolicy`).
 */
const dataDirNode = document.querySelector<HTMLElement>('#data-dir');

async function showDataDir(): Promise<void> {
  if (dataDirNode === null) {
    return;
  }
  try {
    const path = await invoke<string>('dataDir');
    dataDirNode.textContent = path;
  } catch (error) {
    dataDirNode.textContent = 'Could not read the app data folder.';
    console.error('dataDir failed', error);
  }
}

void showDataDir();
