<p align="center">
  <img src="assets/icon.png" width="128" height="128" alt="XiumBrowser">
</p>

<h1 align="center">XiumBrowser</h1>

<p align="center">An anti-detect browser: every profile has its own fingerprint, proxy and storage, spoofed in C++ inside the Chromium core. Works standalone, or with a self-hosted team server.</p>

<p align="center"><a href="README.md">简体中文</a> · <a href="https://github.com/wangwanjie/XiumBrowser/releases">Download</a> · <a href="docs/19-guide.md">Guide</a></p>

> XiumBrowser is an open-source edition maintained by one person: non-commercial and not for profit. No paid tier, no per-profile pricing, no telemetry; the source and the build of every release are public in this repository.

## Upstream and improvements

XiumBrowser is a derivative of [Fury Browser](https://github.com/furyteamtop/fury-antidetect-browser) (by Bogdan Shapovalov and the Fury authors, AGPL-3.0-or-later). Many thanks to the upstream team. Fury's copyright and license notices are kept in [NOTICE](NOTICE) and [LICENSE](LICENSE); this project is not affiliated with or endorsed by the upstream team. Main improvements over upstream:

- Localization: Simplified Chinese UI and docs, with an English README alongside
- Independent branding and endpoints: fully renamed; update checks, core downloads and the team server point at this project's own release source
- In-app updates: checked at launch and periodically, with release notes in a dialog; install and restart, remind later, or skip this version
- Build and release: the core and the client are built in segments on GitHub Actions, signed and notarized; every release ships a full source archive and SHA256SUMS
- Proxies: chained proxies can put a Mihomo node in front of an HTTP / SOCKS5 exit, with one shared entry process across profiles; saved chain routes can be picked directly while editing a profile
- Projects and backup: export all projects at once and bulk-import from a folder
- Stability and messages: render crashes explain the cause in the window; login rejections show a message per error code

## Features

| Feature | Details |
|---|---|
| Isolated profiles | Per-profile user agent and device (GPU, screen, cores, memory), languages, timezone, geolocation, proxy exit and canvas / WebGL / audio noise seed; cookies, cache and extensions kept apart |
| Core-level spoofing | Patched Chromium 159 with the spoofing in C++ ([core/patches](core/patches/)), consistent across the main frame, workers and iframes |
| Proxies | One local relay per profile, DNS through the upstream, fail-closed; bulk import, exit IP and country checked through the proxy, timezone and language can follow the exit; Mihomo subscriptions and chained proxies |
| Tags and bulk actions | Filter by tag, open, assign proxies, warm up and sync windows in bulk |
| Export and backup | Encrypted export of one project or all of them, one click before a move or an update; a whole folder imports back |
| Automation | Local HTTP API (off by default), Playwright / Puppeteer examples, and a built-in MCP server for AI assistants |
| Teams | Optional self-hosted team server with projects, permissions, profile locks and an audit trail; profiles are encrypted on the operator's machine before upload |

The noise is deterministic: a profile produces the **same** canvas hash on every read. A fingerprint that changes between calls describes hardware that moves while you watch it, which stands out more than no spoofing at all.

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
- The app checks for updates on request; an update is installed only after its signature verifies, and never restarts the app while profiles are open.

Step-by-step installation: [docs/15](docs/15-install.md). Using the app once installed (profiles, proxies, importing from other anti-detect browsers, teams and invitations): [docs/19](docs/19-guide.md).

## Ways to run it

| | What you host | For |
|---|---|---|
| **Solo** | nothing | one person, profiles and proxies on this machine |
| **Team, self-hosted** | one server binary + PostgreSQL | a small team |

**Solo is the default**: no account, registration or database, and everything that makes this an anti-detect browser works in full; the team layer adds nothing to the fingerprint. For a team, stand up a server on any VPS with [docs/13](docs/13-self-hosting.md).

## How it fits together

```
desktop (Tauri)  ──socket──▶  agent (Rust)  ──spawn──▶  core (Chromium fork)
     │                           │                        through a local relay
     └──HTTPS──▶ server (optional: teams)
```

- **core** — Chromium 159 fork; spoofing is in C++, never injected JavaScript
- **agent** — the only component holding decrypted secrets: proxy relays, launching, the local automation API
- **server** — organizations, projects, permissions, locking; it never generates a fingerprint and cannot decrypt profile data
- **desktop** — a small Tauri application

Details in [docs/01](docs/01-architecture.md).

## Build from source

```bash
git clone https://github.com/wangwanjie/XiumBrowser && cd XiumBrowser
cargo build --release
```

```bash
cd desktop && npm install && npm run app:build
```

You normally do not build the core: the prebuilt ones shipped with a release are listed in [core/prebuilt.json](core/prebuilt.json), and the app downloads them. To build it yourself: about 2 h 42 min on an Apple M5 (10 cores, 16 GB) with the `macos-arm64-lowmem` configuration, and about 39 GB for the checkout and one build directory. Steps in [docs/03](docs/03-chromium-fork.md).

## Run it

Start the local daemon (this is the whole solo product):

```bash
cargo run -p xiumbrowser-agent -- serve
```

Point it at a core binary if it is not beside the agent:

```bash
XIUMBROWSER_CORE=/path/to/Chromium cargo run -p xiumbrowser-agent -- serve
```

Launch a persona directly, without any store, to see the spoofing work:

```bash
cargo run -p xiumbrowser-agent -- launch shared/personas/windows-11-rtx4060-1920x1080.json --proxy socks5://user:pass@exit.example:1080 --timezone Europe/Berlin
```

## Automation

- **Local API** — turn it on in Settings → Data → Local API (or start the agent with `XIUMBROWSER_API_PORT`); one bearer token creates, changes, deletes, opens and closes profiles. [examples/](examples/) has curl, Playwright and Puppeteer scripts, plus a job runner that goes through every profile one at a time and never leaves a browser open on a failure.
- **MCP server** — open **AI assistants** in the sidebar and press Connect; Claude Desktop, Cursor, Claude Code or any MCP client can then create profiles and proxies, open sites, click, type, take screenshots and warm profiles up in plain words. The server is `xiumbrowser-agent mcp`, shipped in every install; proxy passwords never reach the assistant.
- **Extensions** — install a `.crx`, pick one from the built-in catalogue, or give a Web Store id; the package is fetched through the profile's own proxy, and the extension id survives cloning.
- **Domain lists** — a per-profile blocklist enforced by the relay (DoH cannot route around it); put `@allow-only` on the first line to make it a whitelist.

## Check it yourself

```bash
cd tools/detect-suite && python3 -m http.server 8791
```

Open `http://127.0.0.1:8791/probe.html` in ordinary Chrome and in XiumBrowser and compare the dumps. `xiumbrowser-detect diff` shows what moved; `xiumbrowser-detect gate` runs the release criteria and exits non-zero on failure, so it drops into CI ([tools/detect-suite](tools/detect-suite/README.md)). [`status.html`](tools/detect-suite/status.html) renders the last measurement kept in the repository.

## Documentation

| Doc | Contents |
|---|---|
| [01 Architecture](docs/01-architecture.md) | Components, processes, deployment |
| [02 Fingerprint surface](docs/02-fingerprint-surface.md) | Every vector, where it lives, where it is patched |
| [03 Chromium fork](docs/03-chromium-fork.md) | Building, patch management, moving to a new Chromium |
| [05 Proxy and networking](docs/05-proxy-networking.md) | Relay design, DNS, WebRTC, leak prevention |
| [06 Profile sync](docs/06-profile-sync.md) | Bundle format, encryption, locking, conflicts |
| [07 Detection baseline](docs/07-detection-baseline.md) | Test harness and measurable pass criteria |
| [13 Self-hosting](docs/13-self-hosting.md) | Standing up a team server |
| [14 Team server](docs/14-team-server.md) | Accounts, enrolment, the permission model |
| [15 Installing](docs/15-install.md) | For somebody with no toolchain |
| [19 Guide](docs/19-guide.md) | Everyday use of the application |

Some documents are still in Russian.

## Contributing

Report problems and ideas in [Issues](https://github.com/wangwanjie/XiumBrowser/issues) and read [CONTRIBUTING.md](CONTRIBUTING.md) before sending a patch; report security problems privately as described in [SECURITY.md](SECURITY.md).

## Licence

- Code is released under **AGPL-3.0-or-later** except as listed below; see [LICENSE](LICENSE).
- The Chromium patch series in `core/patches/` is **BSD-3-Clause**, and `shared/` is **Apache-2.0**.
- Copyright notices and third-party components: [NOTICE](NOTICE). Every release carries the complete corresponding source as `xiumbrowser-<version>-source.tar.gz`.

## Acceptable use

For privacy, QA, ad verification, market research and legitimate multi-account management only. Fraud, credential stuffing and phishing are not permitted; see [ACCEPTABLE_USE.md](ACCEPTABLE_USE.md).
