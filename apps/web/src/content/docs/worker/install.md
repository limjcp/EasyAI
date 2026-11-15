---
title: Install the worker
description: Download the EasyAI Worker for Windows, get a one-time enrollment token, and join the public beta.
order: 1
group: Worker
---

The worker app lets a Windows PC contribute spare capacity to the network. During the public
beta, download the installer and get a one-time enrollment token from the
[download page](/download). Worker contribution is open during the beta; the inference API
stays invite-only, and contributing does not create an API key.

The public beta is temporary. The control plane is deleted on **22 November 2026**. After that
date, workers stop connecting and the download page can no longer issue enrollment tokens.

## Requirements

- Windows 10 or 11, 64-bit.
- 8 GB RAM.
- A 4 GB GPU or a CPU that can run LFM3-1.7B.
- About 8 GB of free disk for the app, Ollama, and the LFM3 model.
- Broadband; unmetered preferred.
- Enough free VRAM for the model. The scheduler adds a 15% safety margin over the plan's
  requirement, so a 9,500 MB stage needs at least 10,925 MB of declared or detected VRAM.

The only live model is **LFM3-1.7B**. Qwen3 models are planned and are not callable.

## Download

1. Open the [download page](/download).
2. Download `EasyAI-Worker-Setup.exe` and its `.sha256` file.
3. Compare the file hash with the published value:

   ```powershell
   Get-FileHash .\EasyAI-Worker-Setup.exe -Algorithm SHA256
   ```

The installer is not code-signed. Windows SmartScreen may show "Windows protected your PC".
After verifying the file came from the project and the checksum matches, choose
**More info → Run anyway**. A signed build is planned, not available.

## macOS

macOS 11 Big Sur+ is the target. Apple Silicon and Intel DMGs will be built by GitHub Actions on
macOS runners. No DMG is published or available to install today; the [download page](/download)
will link to one when a signed and notarized release is published.

## Install

1. Run `EasyAI-Worker-Setup.exe`.
2. Follow the wizard. The installer is per-user and installs under
   `%LOCALAPPDATA%\EasyAI Worker`; it does not require administrator rights or a UAC prompt.
3. The current installer does not register the app at Windows sign-in. Autostart is stored as
   a preference for the signed installer that is planned.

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

## Run real inference

The Setup tab leaves the app on the Ollama runner with the `lfm3` model. That is the real inference
path. The Canned runner needs neither Ollama nor a model, but its output is a fixture. Use it only
for self-tests.

## Where data lives

The app keeps local state under `%APPDATA%\EasyAI`:

| Path | Contents |
| --- | --- |
| `policy.json` | The contributor limits written by the Limits screen. |
| `device-key.json` | Ed25519 device keypair; only the public key is sent. |
| `refresh-token` | Rotating device session; never the enrollment token. |
| `logs\sidecar-*.log` | Per-launch sidecar logs used by diagnostics. |
| `model-cache\` | Content-addressed GGUF cache for the llama.cpp backend. |

The worker connects outbound to the control plane. Contributors do not need to open inbound
firewall ports.

## When the beta ends

The control plane is deleted on 22 November 2026. The app stops connecting, and the network no
longer accepts jobs. Do not use the worker for anything that must keep running after that date.

## Next steps

- [Download the worker](/download)
- [Set limits](/docs/worker/limits)
- [Troubleshooting](/docs/worker/troubleshooting)
- [Request API access](/contribute#invite)
