# XiumBrowser 工程审核报告（原名 AntiDetectBrowser）

- 审核对象：Fury 反检测浏览器 0.9.5（commit `5f52e90`），上游 `github.com/furyteamtop/fury-antidetect-browser`
- 审核日期：2026-12-16
- 方式：只读静态审查，加上本机已运行的 Fury 进程（agent、desktop）快照；没有编译，也没有启动浏览器 profile
- 架构：`desktop`（Tauri + React）→ 本地 socket → `agent`（Rust 守护进程，负责代理 relay、启动内核、本地 API、MCP）→ `core`（Chromium 158 + 54 个补丁）；`server`（axum + Postgres）只在团队模式下使用，可选

---

## 1. 代码是否完全开源

**结论：自有代码全部开源，内核以「补丁 + 构建脚本」形式开源，Chromium 源码和 Widevine 不在仓库里。**

| 部分 | 许可证 | 说明 |
|---|---|---|
| agent / server / desktop / shared-rs / platform-rs / tools / core/build / core/args / docs / deploy | AGPL-3.0-or-later | 全部源码在仓库里 |
| core/patches（54 个 Chromium 补丁，含 `components/fury/`） | BSD-3-Clause | 指纹伪装全部在 C++ 层完成，没有注入 JS |
| shared（persona schema 和人设 JSON） | Apache-2.0 | |
| agent/vendor/smoltcp | 0BSD | 只改了 1 处，见 `agent/vendor/smoltcp/FURY.md` |
| Chromium 本体 | Chromium 自身许可 | `core/build/fetch.sh` 在构建时从 Google 拉取 |
| Widevine CDM | 专有，不可再分发 | `link-widevine.sh` 从本机已安装的 Chrome 里取；带 Widevine 的构建产物不能对外分发 |

仓库里没有提交任何可执行二进制，只有图标和字体。

**二开的法律约束（AGPL）：**
- 对外分发 AntiDetectBrowser，或者以网络服务形式提供给他人使用时，必须向用户提供对应的完整源码（含你的修改）。
- 所有原有的 SPDX 头和版权行（共 325 处 "Bogdan Shapovalov"）必须保留，可以在旁边追加自己的版权行。
- 品牌名、logo 可以更换，AGPL 不限制改名。

---

## 2. 后门与安全问题

**结论：没有发现后门、隐藏遥测或数据回传。** 54 个补丁里没有新增外联地址，也没有关闭 sandbox、web security 或忽略证书错误。本地 API 默认关闭，只绑定 127.0.0.1，使用 token 加常量时间比较，并拒绝带 Origin 的请求、校验 Host 防 DNS rebinding。desktop 和 agent 之间走 0600 权限的 Unix socket，或带 owner-only DACL 的命名管道。

### 外联清单

| 目标 | 数据 | 触发时机 | 能否关闭 |
|---|---|---|---|
| api.github.com/repos/furyteamtop/…（`desktop/src-tauri/src/update.rs:35`） | 真实 IP、版本号 UA | 启动时一次，之后每 6 小时一次（`desktop/src/App.tsx:163`） | 设置里可关 |
| api.github.com/repos/furyteamtop/… 内核资产（`agent/src/core_download.rs:84`） | 真实 IP | 用户点「下载内核」时 | 不点就不发 |
| download.db-ip.com（`agent/src/geodb.rs:71`） | 真实 IP | agent 启动 20 秒后检查，库文件超过 32 天才下载 | **没有开关** |
| github.com/MetaCubeX/mihomo（`agent/src/mihomo.rs:130`） | 真实 IP | 第一次使用 Mihomo 节点时；下载后校验 SHA-256 | `FURY_MIHOMO` 可指向本地文件 |
| ipinfo.io（`agent/src/geoip.rs:15`） | 走 profile 代理 | 检测出口 IP 时 | `FURY_IP_CHECK` 可换端点 |
| clients2.google.com（`agent/src/webstore.rs:31`） | 扩展 ID，走代理 | 安装扩展时 | 不装就不发 |
| srv.furybrowser.dev（`desktop/src/defaults.ts:37`） | 账号、组织数据，bundle 端到端加密 | 只在注册或登录团队时 | 可改为自建服务器 |

### 风险项（已核对代码）

| 级别 | 问题 | 位置 | 修复建议 |
|---|---|---|---|
| **高** | 内核下载没有签名或哈希校验，只比对字节数，且来源硬编码为上游仓库（含 pre-release）。二开后如果不改，你的用户点「下载内核」会装上上游的二进制，解除 quarantine 后直接执行 | `agent/src/core_download.rs:84-85`，`agent/src/install_core.rs:118,446` | 改成自己的仓库；内核包加 minisign 签名或内置 SHA-256 清单 |
| **高（二开专属）** | 自动更新的 endpoint 和 minisign 公钥指向上游。不替换的话，上游一发版，你的用户就会被提示安装 Fury | `desktop/src-tauri/tauri.conf.json` 的 `plugins.updater` | 换成自己生成的密钥对和自己的 release 地址 |
| 中 | 钥匙串不可用时 `seal()` 直接返回明文，代理密码、TOTP 种子、cookie 加密密钥会以明文写进 SQLite，界面没有任何提示 | `agent/src/vault.rs:121-127` | 拒绝写入，或在界面上明确告警 |
| 中 | 默认每 6 小时用真实 IP 访问 GitHub，可被关联为同一台机器 | `desktop/src/App.tsx:163` | 默认关闭，或改为走指定代理 |
| 中 | 公开 Issue 打上 `persona` 标签就会触发有 `contents: write` 权限的 workflow；persona id 直接拼进路径 | `.github/workflows/persona-issue.yml`，`.github/ISSUE_TEMPLATE/persona.yml:4` | 二开仓库直接删掉这个 workflow |
| 低 | 允许导出 cookie 的 profile 会开 CDP 端口，并带 `--remote-allow-origins=*`。网页访问不到（relay 拦截 loopback），但同机任意进程都能连 | `agent/src/launcher.rs:394` | 改成精确的 origin |
| 低 | 更新签名私钥没有密码（`-p ""`） | `tools/release/updater-feed.sh:55` | 给私钥加密码 |
| 低 | Unix socket 先 bind 再 chmod，中间有极短的竞争窗口 | `platform-rs/src/ipc.rs` | 先设 umask |

---

## 3. 能否按标签使用不同环境

**结论：每个 profile 都能单独设置 UA、语言、时区、出口 IP；标签目前只用于分组和筛选，还没有「标签 → 环境」的绑定。**

### 每个 profile 可独立设置的项

| 项 | 支持 | 位置 |
|---|---|---|
| UA / OS / GPU / 屏幕（persona） | 是，GPU 和屏幕可用 overrides 换成同 OS 下其他机型 | `shared-rs/src/overrides.rs:35-63` |
| 语言 / Accept-Language / 界面语言 | 是 | `agent/src/store.rs:198`，`launcher.rs:287` |
| 时区 | 是；留空则每次启动按出口 IP 自动跟随 | `store.rs:197`，`ipc.rs:3349-3400` |
| 地理位置 | 是；留空同样跟随出口 | `overrides.rs:54` |
| 出口 IP（代理） | 是，每个 profile 一个；没有代理时默认拒绝启动 | `store.rs:177-191` |
| canvas / WebGL / audio 噪声 | 每个 profile 一个 `fp_seed`，可重新生成 | `store.rs`，`overrides.rs:57` |
| hardwareConcurrency / deviceMemory / 字体 | 是 | `overrides.rs:40-63` |
| WebRTC 策略 | **否**，全局由补丁 0070/0071 决定（合成与出口一致的候选） | `core/patches/0071` |

数据隔离：每个 profile 有独立的 `--user-data-dir`，cookie、缓存、扩展完全分开。代理隔离：每个 profile 一个本地 relay，DNS 交给上游解析，kill-switch 断线时拒绝放行（fail-closed），并关闭 QUIC。

### 标签现状和缺口

- 已有：`tags` 字段（`store.rs:151`）、界面按标签筛选、批量选中后打开、批量设代理、MCP 的 `list_profiles{tag}`。
- 模板（`templates.json`）只在批量新建时套用一次，之后与 profile 不再关联，也不含 persona 和 overrides。
- 缺：
  1. 「标签环境」：tag → {代理池、语言、时区、persona 约束、overrides、启动页}，启动时按「profile 字段 > 标签环境 > persona」的顺序合并。
  2. 按标签一键启动或关闭：本地 API 和 MCP 都要加 `tag` 参数（`agent/src/http.rs:345`，`agent/src/mcp.rs:130`）。
  3. WebRTC 策略按 profile 配置。

---

## 4. 能否被 2captcha 类验证码场景检测

**项目本身没有集成 2captcha 或任何打码服务**：扩展目录明确排除了反打码扩展，MCP 技能说明遇到验证码就停下。用户可以自己往 profile 里装 2captcha 扩展，克隆后扩展 ID 和登录状态保留。

下表是被 2captcha 能解的那些验证码提供方（reCAPTCHA、hCaptcha、Cloudflare Turnstile）识别出来的风险：

| 向量 | 现状 | 风险 |
|---|---|---|
| navigator.webdriver、cdc_ 变量 | 已处理 | 低 |
| TLS（JA3/JA4）、HTTP/2 指纹 | 原生 BoringSSL，与 Chrome 一致 | 低 |
| 主框架、Worker、iframe 一致性 | release gate 要求 0 处差异 | 低 |
| **CDP 自动化（Playwright / Puppeteer）** | 调用 `Runtime.enable` 后会产生可测的计时差异，上游已确认补丁无法消除 | **用自动化时高**，手动操作时低 |
| **`X-Client-Data` / `X-Browser-Validation` 请求头** | 真 Chrome 访问 Google 时会发，这里不发，reCAPTCHA 能看到 | **中高**（直接影响 reCAPTCHA v3 / Enterprise 评分） |
| 默认组件扩展缺失（Docs Offline、Web Store Payments） | 可被检测，未修复 | 中 |
| 跨 OS persona（Mac 上跑 Windows 人设） | 语音列表会暴露 macOS；TCP/OS 指纹也对不上 | 跨 OS 时高 |
| Widevine | 机器上没装 Chrome 时没有 DRM | 中 |
| QUIC 只走 h2 | 与真 Chrome 挂代理表现相同 | 低到中 |
| IP 信誉 | 取决于代理质量 | **通常是最大因素** |

仓库里的 release gate 写了 reCAPTCHA v3 中位数 ≥ 0.7、Cloudflare 通过率 ≥ 90% 的标准，但没有实测记录。

**改进建议：** 实现 `X-Client-Data`；补齐两个组件扩展；persona 强制与宿主 OS 一致；使用住宅或移动代理；自动化改用不依赖 `Runtime.enable` 的输入驱动；把 reCAPTCHA v3 和 Turnstile 实测加入 `tools/detect-suite/checkers`。

---

## 5. 性能报告（CPU / 内存）

### 实测（本机已运行的 Fury，无 profile 打开）

| 进程 | RSS | CPU |
|---|---|---|
| fury-agent | 23 MB | 42 分钟累计 13.8 s（约 0.5%），17 线程 |
| fury-desktop | 107 MB | 20 线程 |
| WebKit 子进程 ×12 | 合计约 196 MB | — |

119 MB 的 GeoIP 库走 mmap，不常驻内存。

### 估算（按代码推算，未实测）

| 组件 | 资源点 | 影响 | 位置 |
|---|---|---|---|
| Chromium（最大头） | 每个 profile 一套完整进程，且没有任何内存限制参数 | 每 profile 300–600 MB，50 个约 15–30 GB | `agent/src/launcher.rs:197-389` |
| Chromium | 后台模式带 `--disable-backgrounding-occluded-windows` | 被遮挡的窗口也满帧跑，多开时 CPU 明显升高 | `launcher.rs:363` |
| agent | 团队 bundle 打包 + 加密全部在内存里，且同步跑在 tokio worker 上 | 峰值约 bundle 的 3 倍，关闭时会卡住一个 worker | `agent/src/bundle.rs:312-402` |
| agent | 窗口同步的回放队列无界 | 连续滚动时会积压 | `agent/src/mirror.rs:180` |
| agent | 日志只在启动时轮转 | 长时间运行可能无限增长 | `agent/src/logging.rs:34` |
| desktop | 每 5 s 全量轮询 5 个 IPC，另有 1–3 s 的轮询 | 空闲时 3–4 次请求/s，每次整表重渲染 | `desktop/src/App.tsx:206,263,285` |
| 补丁 canvas | 读回时逐像素加噪声 | 1080p 的 `toDataURL` 额外约 10–40 ms | `core/patches/0030` |
| 补丁 getter | clientRects 种子、screen、network 每次调用都查配置 | 每次 50–150 ns，且可被计时探测 | `core/patches/0001,0020,0122` |
| server | 下载整包读进内存，文件 IO 同步阻塞 | 内存 = bundle × 并发数 | `server/src/api.rs:5142` |

### 优化优先级

1. 给 Chromium 加 `--renderer-process-limit`、`--disk-cache-size`，并提供「省内存模式」。按每 profile 400 MB 估算，50+ 开需要 32–64 GB 内存。
2. 后台模式默认去掉 `--disable-backgrounding-occluded-windows`，只在窗口同步或自动化时开启。
3. bundle 打包放进 `spawn_blocking`，再改成流式 AEAD。
4. UI 轮询：窗口隐藏时暂停；改为 agent 主动推送变更事件。
5. 补丁中被频繁调用的 getter 加 static 缓存。
6. 窗口同步的回放队列改为有界队列，并合并滚动事件。
7. 日志在运行中按大小轮转，并对重复错误限流。
8. server 下载改为流式。

以上估算需要实际开 10–50 个 profile 压测验证。

---

## 6. 二开改造清单

### 6.1 必须先做（安全与归属）
- [ ] `agent/src/core_download.rs:85`、`desktop/src-tauri/src/update.rs:35`：仓库地址改成自己的
- [ ] `tauri.conf.json`：updater 的 endpoint 和 pubkey 换成自己的密钥对
- [ ] 内核包加签名校验
- [ ] `desktop/src/defaults.ts:37`：清空默认团队服务器 `srv.furybrowser.dev`
- [ ] 删除 `.github/workflows/persona-issue.yml`；`tools/ci/check-commit-identity.py`、`check-repo-url.py`、`check-wallet.py` 按新仓库改写或删除

### 6.2 移除合作、推广与捐赠
- [ ] `desktop/src/components/Partner.tsx`（proxys.io refid=278406、优惠码 FURY10 / FURY35）
- [ ] `Settings.tsx` 的 `partners` 和 `products` 标签页（FuryCRM、SEO Fury、FuryMail，第 1083-1096 行）
- [ ] `Proxies.tsx:153-184` 的「Buy proxies」按钮
- [ ] `DonateBanner.tsx`、`donate.ts`（USDT 地址）
- [ ] 18 种语言里的 `partner.*`、`prod.*`、`support.*` 键
- [ ] Telegram 链接（`t.me/shapovalovbogdan`、`t.me/mrbogdan`）
- [ ] README 的 Support 段、`.github/FUNDING.yml`、`site/`

### 6.3 改名（约 461 个文件、7125 处）
| 层 | 内容 |
|---|---|
| 用户可见 | 窗口标题、`productName`、`index.html`、`Brand.tsx` / `Sidebar.tsx` 文字、18 种语言约 70 条文案、Info.plist 权限提示、NSIS 提示与安装包名 |
| 包标识 | `identifier` → 建议 `cn.vanjay.AntiDetectBrowser`；内核 `MAC_BUNDLE_ID`（`core/patches/0900-branding.patch`）；`agent/src/dock.rs:27` 写死的 `dev.fury.core` 和 Team ID `JKN8WHX7FS` |
| 数据与进程 | 应用数据目录（`platform-rs/src/dirs.rs`）、`fury.db`、钥匙串 service `dev.fury.agent`、socket / 管道名、`.fury` 导出扩展名、`x-fury-*` 请求头 |
| 二进制 | `fury-agent`、`fury-desktop`、`fury-server`、`fury-detect` 及 crate 名 |
| 环境变量 | 94 个 `FURY_*` |
| 内核 | `Fury.app` / `Fury Helper`、`components/fury/`、`fury-*` 命令行开关、agent 查找内核的路径（`agent/src/main.rs:872-896`） |
| 图标 | `assets/` 源图与生成脚本、`desktop/src-tauri/icons/`（19 个）、`installer/*.bmp` |

内核改名后必须重新构建 Chromium（上游实测 M5 上约 2 小时 42 分钟、约 39 GB 磁盘），并重新跑 `core/verify/verify-0900.py`，确认 UA 和 brands 不泄露品牌名。

### 6.4 签名与打包（参考 Lumen）
- Team ID `X6B6C6U6QV`，按 Team ID 精确匹配 `Developer ID Application` 身份，notarytool 配置名 `vanjay_mac_stapler`
- `tools/release/sign-core.sh`、`sign-shell.sh` 已有完整的由内向外签名、公证、staple 流程，只需替换环境变量名和默认值，并改为按 Team ID 查找身份（Lumen `Scripts/build_dmg.sh:58-96` 的做法）
- 新生成 Tauri updater 密钥对，私钥加密码

### 6.5 其他改进
- 实现「标签环境」和按标签批量启动（见第 3 节）
- vault 明文回退改为告警（见第 2 节）
- 性能优化前 3 项（见第 5 节）
- 对抗 reCAPTCHA：`X-Client-Data`、组件扩展（见第 4 节）
