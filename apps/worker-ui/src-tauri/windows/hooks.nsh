; KONX Worker NSIS uninstall hooks (native worker app, Task 6).
;
; Product promise documented in README.md:
; - live device credentials are ALWAYS removed on uninstall (device key +
;   refresh token + policy); a stale live session must never survive the app;
; - `recovery-code` is deliberately kept so a reinstall on the same Windows
;   account can restore the same wallet. Delete it manually before handing the
;   computer to someone else;
; - the downloaded model cache is large and optional, so an interactive
;   uninstall asks before deleting it. A silent uninstall keeps the cache.
;
; `$APPDATA` in an NSIS uninstaller is the uninstalling user's Roaming folder,
; which is where the Tauri core stores `%APPDATA%/KONX`.
;
; The legacy EasyAI installer/uninstaller is a separate product with its own
; compiled hook, so it keeps deleting `$APPDATA%\EasyAI` and can never touch
; the KONX folder. KONX copies the EasyAI wallet on first launch; the copy has
; to succeed before the user uninstalls EasyAI.

!macro NSIS_HOOK_PREUNINSTALL
  ; Best effort: a missing file is fine. Never fail the uninstall over data.
  Delete "$APPDATA\KONX\device-key.json"
  Delete "$APPDATA\KONX\refresh-token"
  Delete "$APPDATA\KONX\policy.json"

  ; Keep the cache unless the operator explicitly says otherwise.
  IfSilent konx_keep_cache
  MessageBox MB_YESNO|MB_ICONQUESTION "Also delete the downloaded KONX model cache? Choose No to keep it for a future install." IDNO konx_keep_cache
  RMDir /r "$APPDATA\KONX\model-cache"

  konx_keep_cache:
!macroend
