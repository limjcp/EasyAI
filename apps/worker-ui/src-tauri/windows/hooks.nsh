; EasyAI Worker NSIS uninstall hooks (native worker app, Task 6).
;
; Product promise documented in README.md:
; - device credentials are ALWAYS removed on uninstall (device key + refresh
;   token + policy); a stale credential must never survive the app;
; - the downloaded model cache is large and optional, so an interactive
;   uninstall asks before deleting it. A silent uninstall keeps the cache.
;
; `$APPDATA` in an NSIS uninstaller is the uninstalling user's Roaming folder,
; which is where the Tauri core stores `%APPDATA%/EasyAI`.

!macro NSIS_HOOK_PREUNINSTALL
  ; Best effort: a missing file is fine. Never fail the uninstall over data.
  Delete "$APPDATA\EasyAI\device-key.json"
  Delete "$APPDATA\EasyAI\refresh-token"
  Delete "$APPDATA\EasyAI\policy.json"

  ; Keep the cache unless the operator explicitly says otherwise.
  IfSilent easyai_keep_cache
  MessageBox MB_YESNO|MB_ICONQUESTION "Also delete the downloaded EasyAI model cache? Choose No to keep it for a future install." IDNO easyai_keep_cache
  RMDir /r "$APPDATA\EasyAI\model-cache"

  easyai_keep_cache:
!macroend
