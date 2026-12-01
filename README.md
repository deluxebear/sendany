# SendAny

**English** | [简体中文](./README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/deluxebear/sendany?display_name=tag)](https://github.com/deluxebear/sendany/releases/latest)
[![CI](https://github.com/deluxebear/sendany/actions/workflows/ci.yml/badge.svg)](https://github.com/deluxebear/sendany/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

SendAny is a **single-binary** LAN file and message transfer tool built with **Rust (Axum + Rustls + WebSocket)** and an embedded **TypeScript / WebRTC** web app. Start one executable on your machine, scan the terminal QR code (or open the LAN URL on any browser or mobile device), and transfer large files, folders, images, and text across devices on the same network.

---

## Demo

<p align="center">
  <a href="https://github.com/deluxebear/sendany/releases/download/v0.1.0/sendany-promo.mp4">
    <img src="./docs/demo-preview.gif" alt="SendAny Real Dual-Device Live Demo" width="100%" />
  </a>
</p>

<p align="center">
  <sub>
    100% real live capture against the compiled <code>sendany</code> binary (LAN discovery, P2P chat, mode negotiation, 96 MB multi-file auto-accept transfer, EN/ZH switch &amp; QR room).<br />
    ▶ <a href="https://github.com/deluxebear/sendany/releases/download/v0.1.0/sendany-promo.mp4"><strong>Watch / Download Full 1080p Promo Video with Audio (sendany-promo.mp4 · 50s · 9.0 MB)</strong></a>
  </sub>
</p>

---

## Features

- **Single Static Binary**: All web UI assets (`web/dist`) are embedded at compile time via `rust-embed`—no Node.js runtime, reverse proxy, or external database required.
- **Dual-Mode Transfer with Receiver Negotiation**:
  - **⚡ LAN Relay (Zero-Disk Stream)**: Streams chunks directly in memory over WebSocket via the local Rust server without touching server disk—great when mDNS/ICE firewall rules block direct WebRTC or when you want effortless multi-device LAN compatibility.
  - **🔗 Pure WebRTC P2P**: Encrypted peer-to-peer DataChannel directly between browsers once signaling completes; the Rust server only handles discovery and SDP/ICE exchange.
  - **Per-Transfer Mode Selection**: Choose the preferred transport mode when sending and let the receiver confirm or negotiate.
- **Large File & Folder Streaming**:
  - Multi-file selection (sent sequentially in a batch) and full folder transfers packaged on-the-fly as streaming **STORE-mode ZIP** archives without exhausting browser RAM.
  - Uses the **File System Access API** on supported desktop browsers to stream directly to disk, and automatically falls back to an **OPFS Web Worker** stream (with 120-second / `pagehide` auto-cleanup) on Safari, iOS, and Firefox.
  - End-to-end **SHA-256** integrity verification for every transferred file.
- **Chat, Clipboard & Local Persistence**:
  - Send text messages, paste screenshots/images directly (`Ctrl+V` / `Cmd+V`), preview image thumbnails, toggle **Auto-Accept**, and keep message & transfer history saved locally in `localStorage` with quick file-location hints.
- **Built-in Local CA & Onboarding**:
  - First launch generates a persistent local Root CA and signs a server certificate covering detected LAN IPs (plus custom `--san` entries).
  - Serves an HTTP onboarding page (`--http-port`, default `8080`) with one-tap `/ca.crt` download and prints a join **QR code** directly in the terminal.
  - Optional shared access password (`--password`) protects both configuration APIs and WebSocket signaling; private room codes keep transfers isolated.
- **Bilingual UI & Installable PWA**:
  - Built-in **English** and **简体中文** interface with automatic browser-language detection and instant manual switching (stored in `localStorage`), plus installable PWA support.

---

## Installation

### Quick Install (`curl | bash`) — Linux & macOS

Install the latest release binary directly into `/usr/local/bin` (if writable/root) or `~/.local/bin`, with automatic OS/architecture detection and `SHA256SUMS.txt` verification:

```bash
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | bash
```

Optional environment variables:

```bash
# Install a specific release tag
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | SENDANY_VERSION=v0.1.0 bash

# Install to a custom directory
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | SENDANY_INSTALL_DIR=/usr/local/bin bash
```

Prefer inspecting the script before running it?

```bash
curl -fsSLO https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh
less install.sh
bash install.sh
```

### Prebuilt Binaries (GitHub Releases)

Download archives directly from the [GitHub Releases](https://github.com/deluxebear/sendany/releases/latest) page:

| Platform | Architecture | Archive |
| :--- | :--- | :--- |
| Linux | x86_64 | `sendany-linux-x86_64.tar.gz` |
| Linux | aarch64 (ARM64) | `sendany-linux-aarch64.tar.gz` |
| macOS | Apple Silicon (arm64) | `sendany-macos-aarch64.tar.gz` |
| macOS | Intel (x86_64) | `sendany-macos-x86_64.tar.gz` |
| Windows | x86_64 | `sendany-windows-x86_64.zip` |

Verify checksums after downloading (`SHA256SUMS.txt` is attached to every release):

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf sendany-linux-x86_64.tar.gz
./sendany --version
```

### Build from Source

Prerequisites: **Node.js 20+**, **pnpm**, and **Rust (stable)**.

```bash
git clone https://github.com/deluxebear/sendany.git
cd sendany

# 1. Build the embedded web frontend first
cd web && pnpm install && pnpm run build && cd ..

# 2. Compile the release binary
cargo build --release

# 3. Run SendAny
./target/release/sendany
```

---

## Quick Start

Start the server on your host machine:

```bash
sendany
```

On startup, SendAny prints:
- The primary **HTTPS URL** (default port `8443`) and a scannable **QR code** in the terminal.
- The auxiliary **HTTP onboarding URL** (default port `8080`), which lets mobile devices easily download `/ca.crt` and trust the local LAN certificate.

Common launch examples:

```bash
# Custom ports and shared LAN password
sendany --https-port 8443 --http-port 8080 --password mysecret

# Add a custom STUN server (empty by default for strictly offline LAN use)
sendany --stun stun:stun.example.org:3478

# Disable built-in TLS when running behind an external HTTPS reverse proxy
sendany --no-tls --https-port 8080 --http-port 0
```

---

## CLI Flags & Environment Variables

All CLI options can also be configured via environment variables:

| CLI Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `--bind` | `SENDANY_BIND` | `0.0.0.0` | Listen address. |
| `--https-port` | `SENDANY_HTTPS_PORT` | `8443` | Primary HTTPS server port (serves HTTP when `--no-tls` is set). |
| `--http-port` | `SENDANY_HTTP_PORT` | `8080` | Auxiliary HTTP onboarding & `/ca.crt` download port (`0` disables). |
| `--no-tls` | `SENDANY_NO_TLS` | `false` | Disable built-in HTTPS (for external reverse-proxy TLS termination). |
| `--tls-cert` | `SENDANY_TLS_CERT` | — | Path to an external TLS certificate (PEM). |
| `--tls-key` | `SENDANY_TLS_KEY` | — | Path to an external TLS private key (PEM). |
| `--data-dir` | `SENDANY_DATA_DIR` | `~/.config/sendany` | Directory for persistent CA certificates and runtime data. |
| `--password` | `SENDANY_PASSWORD` | — | Optional shared password protecting web config and signaling. |
| `--stun` | `SENDANY_STUN` | — | Custom STUN server URL (repeatable; empty for offline LAN). |
| `--san` | `SENDANY_SAN` | — | Extra SAN domain or IP for self-signed cert generation (repeatable). |

---

## Automated Releases (GitHub Actions)

Releases are automated with [`.github/workflows/release.yml`](./.github/workflows/release.yml):

1. Tag a commit matching `v*` and push it to GitHub:
   ```bash
   git tag -a v0.1.0 -m "Release v0.1.0"
   git push origin v0.1.0
   ```
2. GitHub Actions builds and tests the web frontend (`web/dist`), cross-compiles binaries for Linux (`x86_64`, `aarch64`), macOS (`aarch64`, `x86_64`), and Windows (`x86_64`), generates `SHA256SUMS.txt`, and publishes a GitHub Release automatically.

---

## License

Licensed under the [MIT License](./LICENSE).
