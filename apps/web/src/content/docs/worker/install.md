---
title: Install the worker
description: Download the KONX Worker for Windows or macOS, get a one-time enrollment token, and join the public beta.
order: 1
group: Worker
---

The worker app lets a Windows or macOS PC contribute spare capacity to the network. During the public
beta, download the installer and get a one-time enrollment token from the
[download page](/download). Worker contribution is open during the beta; the inference API
stays invite-only, and contributing does not create an API key.

The public beta is temporary. The control plane is deleted on **30 November 2026, 11:59 PM ET
(1 December 2026, 04:59 UTC)**. After that date, workers stop connecting and the download page can
no longer issue enrollment tokens.

## Upgrading from EasyAI Worker

If you already contributed with EasyAI Worker, your wallet is under
`%APPDATA%\EasyAI` on Windows (`~/Library/Application Support/EasyAI` on macOS). KONX copies
those session files on first launch. Keep the old app installed until that copy succeeds:

1. Install KONX while EasyAI Worker is still installed. Do not uninstall EasyAI first, and do
   not delete `%APPDATA%\EasyAI` manually.
2. Close EasyAI Worker, then open KONX once.
3. Confirm the KONX tab shows the same balance and worker. If it does not, stop and
   retry before removing anything.
4. Only then uninstall EasyAI Worker.

On macOS, install the KONX DMG while the old EasyAI app is still installed, open KONX once,
confirm the balance in the KONX tab, then remove the old EasyAI app.

The old EasyAI uninstaller removes its local wallet data. If it runs before KONX copies the
wallet, the balance can be lost.

## Requirements

- Windows 10 or 11, 64-bit, or macOS 11 Big Sur or later.
- Apple Silicon or Intel on macOS.
- 8 GB RAM.
- A 4 GB GPU or a CPU that can run LFM3-1.7B.
- About 8 GB of free disk for the app, Ollama, and the LFM3 model.
- Broadband; unmetered preferred.
- Enough free VRAM for the model. The scheduler adds a 15% safety margin over the plan's
  requirement, so a 9,500 MB stage needs at least 10,925 MB of declared or detected VRAM.

The only live model is **LFM3-1.7B**. Qwen3 models are planned and are not callable.

## Download

1. Open the [download page](/download).
2. Windows: download `KONX-Worker-Setup.exe` and its `.sha256` file.
   macOS: download `KONX-Worker-0.1.0-arm64.dmg` for Apple Silicon or
   `KONX-Worker-0.1.0-x64.dmg` for Intel, plus its `.sha256` file.
3. Compare the file hash with the published value.

   Windows PowerShell:

   ```powershell
   Get-FileHash .\KONX-Worker-Setup.exe -Algorithm SHA256
   ```

   macOS:

   ```bash
   # Apple Silicon
   shasum -a 256 ~/Downloads/KONX-Worker-0.1.0-arm64.dmg
   # Intel
   shasum -a 256 ~/Downloads/KONX-Worker-0.1.0-x64.dmg
   ```

The Windows installer is not code-signed. Windows SmartScreen may show "Windows protected your
PC". After verifying the file came from the project and the checksum matches, choose
**More info → Run anyway**. A signed build is planned, not available.

## Install

### Windows

1. Run `KONX-Worker-Setup.exe`.
2. Follow the wizard. The installer is per-user and installs under
   `%LOCALAPPDATA%\KONX Worker`; it does not require administrator rights or a UAC prompt.
3. The current installer does not register the app at Windows sign-in. Autostart is stored as
   a preference for a future signed installer.

### macOS

Both DMGs are signed with a Developer ID Application certificate and notarized by Apple.

1. Open the downloaded DMG.
2. Drag **KONX Worker** to the Applications folder.
3. Launch it from Applications. Gatekeeper should allow it without a right-click override.

## Set up Ollama and LFM3

The app installs the engine and model for you:

1. Open the **Setup** tab.
2. Choose **Set up automatically**.
3. Keep the app open while it downloads about 3 GB. It downloads the pinned Ollama installer,
   verifies its SHA-256 before running it, starts the local Ollama server, and pulls
   `lfm3:latest`.
4. Wait for **Ready for work**, then choose **Continue to enrollment**.

You do not need to install Ollama separately or run `ollama pull`. The app only starts an Ollama
server it launched itself and stops that server when the app exits. If setup fails, use **Check
again** and read the error shown in the app.

The automatic installer is Windows-only in this release. On macOS, install Ollama yourself, pull
LFM3, then choose **Check again**.

## Enroll

1. Open the app.
2. On the [download page](/download#token), choose **Get enrollment token** and copy the token.
   It is shown once and expires 30 minutes after it is issued.
3. Paste the token into the app.
4. Keep or edit the server address. Use the origin you downloaded from, shown here as
   `https://<your-domain>`.
5. Choose **Enroll this computer**.

The token is used once and discarded; it is never written to disk. The app stores a rotating
device session instead, so later starts do not need the enrollment token.

## Save your wallet recovery code

After enrollment, the **KONX credits** tab shows a recovery code beginning with `krc_`. It restores
the same worker and wallet after a reinstall or on another computer. Copy it and keep it private:
anyone with the code can recover that wallet.

To use it, tick **Restore an existing wallet with a recovery code** on the Enroll tab and paste the
code. On Windows, a normal reinstall on the same account restores automatically because the
uninstaller keeps the local recovery-code file while removing the live device credentials. Delete
that file manually if you are handing the computer to someone else.

## Run real inference

The Setup tab leaves the app on the Ollama runner with the `lfm3` model. That is the real inference
path. The Canned runner needs neither Ollama nor a model, but its output is a fixture. Use it only
for self-tests.

## Where data lives

The app keeps local state under `%APPDATA%\KONX` on Windows and
`~/Library/Application Support/KONX` on macOS:

| Path | Contents |
| --- | --- |
| `policy.json` | The contributor limits written by the Limits screen. |
| `device-key.json` | Ed25519 device keypair; only the public key is sent. |
| `refresh-token` | Rotating device session; never the enrollment token. |
| `recovery-code` | Wallet recovery code, kept by the Windows uninstaller. |
| `logs\sidecar-*.log` | Per-launch sidecar logs used by diagnostics. |
| `model-cache\` | Content-addressed GGUF cache for the llama.cpp backend. |

The worker connects outbound to the control plane. Contributors do not need to open inbound
firewall ports.

## When the beta ends

The control plane is deleted on 30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC). The
app stops connecting, and the network no longer accepts jobs. Do not use the worker for anything
that must keep running after that date.

## Next steps

- [Download the worker](/download)
- [Set limits](/docs/worker/limits)
- [Troubleshooting](/docs/worker/troubleshooting)
- [Request API access](/contribute#invite)
