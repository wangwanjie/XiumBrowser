<p align="center">
  <img src="assets/AppIcon.png" width="128" height="128" alt="XiumBrowser">
</p>

<h1 align="center">XiumBrowser</h1>

<p align="center">An anti-detect browser: every profile has its own fingerprint, proxy and storage, spoofed in C++ inside the Chromium core. Works standalone, or with a self-hosted team server.</p>

<p align="center"><a href="README.md">简体中文</a> · <a href="https://github.com/wangwanjie/XiumBrowser/releases">Download</a></p>

## Features

| Feature | Details |
|---|---|
| Isolated profiles | Per-profile user agent and device (GPU, screen, cores, memory), languages, timezone, geolocation, proxy exit and canvas / WebGL / audio noise seed; cookies, cache and extensions kept apart |
| Core-level spoofing | Self-built Chromium 158 with the spoofing in C++ patches, consistent across the main frame, workers and iframes |
| Proxies | One local relay per profile, DNS through the upstream, fail-closed; bulk import, exit IP and country checked through the proxy, timezone and language can follow the exit |
| Tags and bulk actions | Filter by tag, open, assign proxies, warm up and automate in bulk |
| Automation | Local HTTP API (off by default), Playwright / Puppeteer examples, and a built-in MCP server for AI assistants |
| Teams | Optional self-hosted team server with projects, permissions, profile locks and an audit trail; profiles are encrypted on the operator's machine before upload |

## Download

Get the files for your platform from [Releases](https://github.com/wangwanjie/XiumBrowser/releases):

| Platform | Application | Browser core |
|---|---|---|
| macOS Apple silicon | `XiumBrowser_<version>_aarch64.dmg` | `xiumbrowser-core-<version>-macos-arm64.tar.xz` |
| macOS Intel | `XiumBrowser_<version>_x64.dmg` | `xiumbrowser-core-<version>-macos-x86_64.tar.xz` |
| Windows x64 | `xiumbrowser-<version>-windows-x64-setup.exe` | `xiumbrowser-core-<version>-windows-x64.tar.xz` |
| Linux (team server) | `xiumbrowser-server-<version>-linux-{x86_64,aarch64}.tar.gz` | — |

- macOS builds are notarized by Apple: open the DMG and drag the app to Applications.
- On first launch the app offers to download the browser core; the core is signed and is not installed if its signature does not verify.
- The Windows installer is not code-signed yet; choose "More info → Run anyway" at the SmartScreen prompt.
- `SHA256SUMS` lists a checksum for every file.

## Source

XiumBrowser is derived from [Fury](https://github.com/furyteamtop/fury-antidetect-browser) (AGPL-3.0) and released under the same licence. Every release carries the complete corresponding source as `xiumbrowser-<version>-source.tar.gz`; the Chromium patch series is BSD-3-Clause.

## Acceptable use

For privacy, QA, ad verification, market research and legitimate multi-account management only. Fraud, credential stuffing and phishing are not permitted.
