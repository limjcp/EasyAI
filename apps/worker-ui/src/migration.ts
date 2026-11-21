/**
 * First-launch wallet migration notice.
 *
 * `dataDirStatus` reports when KONX could not copy the legacy EasyAI session
 * and is running from the legacy folder for this launch. That warning is
 * safety-critical: the operator must not uninstall EasyAI until the copy
 * succeeds, so `main.ts` pins it instead of routing it through the auto-hiding
 * `notify` timeout.
 */
export interface DataDirStatus {
  path: string;
  legacyFallback: boolean;
  warning: string | null;
}

export function migrationNotice(status: DataDirStatus): string | null {
  if (!status.legacyFallback) return null;
  return 'KONX could not copy your EasyAI wallet. Your existing wallet is still in use; do not uninstall EasyAI Worker until the copy succeeds.';
}
