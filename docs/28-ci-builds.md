# 28. GitHub Actions 构建与发版

客户端在 GitHub 托管 runner 上构建（仓库公开，托管 runner 免费）；内核自 0.11.1 起使用上游
发布的成品，只有 Intel Mac 沿用自编版本（见第 1 节）。本机的
`tools/release/*.sh` 流程仍然可用，CI 复用其中的签名、DMG 与打包脚本，产物命名与本地发版相同。

| 工作流 | 作用 | 触发 |
| --- | --- | --- |
| `core-build.yml` + `core-build-platform.yml` | 内核分段接力编译、签名公证、`.sig`。平时不用，只为 Intel Mac 保留 | 手动（workflow_dispatch） |
| `release.yml` | 三平台客户端、`latest.json`、正式 release，附内核包、server 包、`SHA256SUMS` | 推送 `v*` tag，或手动 |
| `server-release.yml` | server 静态二进制与 ghcr 镜像 | 被 `release.yml` 调用；网页上手动发布 release 时也会触发 |

## 1. 内核来源

`core/prebuilt.json` 固定每个平台的来源、`sha256`、`core_build` 与引擎哈希：

| 平台 | 来源 |
| --- | --- |
| windows-x64 | 上游 [furyteamtop/fury-antidetect-browser](https://github.com/furyteamtop/fury-antidetect-browser/releases) 的 `fury-core-*`，原样分发 |
| macos-arm64 | 上游的 `fury-core-*`，用 `tools/release/resign-prebuilt-core.sh` 换成本项目的 Bundle ID、名称、图标并重新签名公证 |
| macos-x86_64 | 上游不提供，用本仓库自编的 0.10.7（运行 52717916042） |

发版时 `tools/ci/fetch-prebuilt-core.sh` 下载并核对哈希，原样改名为 `xiumbrowser-core-<版本>-<平台>.tar.xz`，
再用更新私钥生成 `.sig`（Agent 只装有这个签名的内核）。下载失败、哈希不符或缺签名都会让发版失败。

macOS 必须重新签名：环境的 Cookie 由内核用钥匙串条目 `Chromium Safe Storage` 加密，该条目只授权给
「`cn.vanjay.XiumBrowser.core` + 团队 X6B6C6U6QV」。直接分发上游签名的包，用户会看到授权弹窗，
拒绝后原有 Cookie 读不出来，Chromium 会把它们删除。

两个 macOS 包放在标签为 `prebuilt-core-<Chromium 版本>` 的 pre-release 里，文件名以 `xium-core-` 开头，
与客户端查找的 `xiumbrowser-core-` 区分开，免得被当成可安装的内核。

上游内核认 `--fury-*` 启动参数，自编内核认 `--xiumbrowser-*`，Agent 两套一起传
（`agent/src/launcher.rs` 的 `CORE_PREFIXES`），所以两种内核都能用，不需要判断装的是哪一种。

**换成新的上游内核**：

1. 合并上游代码，`agent/src/main.rs` 的 `CORE_BUILD` 与 Windows 的 `CORE_BUILD_ENGINE` 用上游的值。
2. 下载上游的 macOS 包，在本机重新签名（几分钟）：
   `tools/release/resign-prebuilt-core.sh fury-core-<版本>-macos-arm64.tar.xz xium-core-<Chromium 版本>-macos-arm64.tar.xz`，
   上传到 `prebuilt-core-*` 那个 pre-release。脚本最后打印两个哈希。
3. 更新 `core/prebuilt.json` 里这两个平台的 `url`、`sha256`、`core_build`、`engine_sha256`，
   macOS 的引擎哈希用脚本打印的值；有单元测试核对它与 `agent/src/main.rs` 一致。
4. Chromium 大版本变了时，旧的 Intel 内核会被判为过期而拒绝启动：先用 `core-build.yml` 重编 Intel 版，
   或者放弃这个平台。

## 1a. 自编内核：分段接力（仅 Intel Mac 需要）

托管 runner 单个 job 最长 6 小时，标准规格只有 3–4 核，一次 Chromium 官方构建（ThinLTO + PGO）
要一两天，所以拆成多段 job 接力：

1. **第一段**：下载官方源码包 `chromium-<版本>-lite.tar.xz`（约 1 GB，解开约 7.3 GB），
   用 `tools/ci/chromium-tarball-deps.py` 按源码包自带的 `DEPS` 补齐源码包里没有的东西
   （clang、rust 工具链、gn、ninja、Node、dsymutil、rc.exe、macOS / Windows 的 PGO 配置），
   `git init` 后用 `core/build/apply.sh` 套补丁、替换图标，按 `core/args/<平台>.gn` 执行 `gn gen`。
2. **每一段**：ninja 编到本段截止时间（默认从 job 开始算 290 分钟）。没编完就收到 SIGINT 停下，
   用 GNU tar `--remove-files` 边打包边删（磁盘峰值约等于源码树本身），zstd 压缩、按 1.9 GB 分卷，
   上传为 artifact `core-state-<平台>`；下一段下载后边解边删分卷，ninja 依据 `.ninja_log` 续编。
3. **编完的那一段**：顺带编出 `chrome/installer/mac:copy_signing chrome:entitlements`（macOS），
   只把签名打包需要的文件上传为 `core-product-<平台>`，接力状态随后删除。
4. **package**：macOS 在同架构 runner 上用 `tools/release/sign-core.sh` 签名并公证（有 secrets 时），
   打成 `xiumbrowser-core-<版本>-<平台>.tar.xz`，再用更新私钥生成 `.sig`，保留为 artifact
   `core-<平台>`（90 天）；填了 `release_tag` 时同时上传到该 release。

段数上限 12（`tools/ci/gen-core-workflow.py` 生成，改段数改这里再重新生成）。

| 平台 | runner | 规格（实测） | 可用磁盘 |
| --- | --- | --- | --- |
| macos-arm64 | macos-15 | 3 核 M1，7 GB 内存，Xcode 26.3 | 44 GB，删掉其余 Xcode 和模拟器后约 90 GB |
| macos-x64 | macos-15-intel | 4 核，14 GB 内存，Xcode 26.3 | 104 GB |
| windows-x64 | windows-2022 | 4 核，16 GB 内存，VS 2022 Enterprise | D: 148 GB（工作区在 D:） |

Windows 的 SDK 是另一回事：`build/vs_toolchain.py` 的 `SDK_VERSION` 指定确切版本
（158 是 10.0.28000.0），runner 镜像通常落后一个版本，所以每段开头都按 winget-pkgs 的清单
下载安装那个版本（约 5 分钟）。

源码包里没有、`tools/ci/chromium-tarball-deps.py` 需要补齐的东西，按 `DEPS` 的条件全取、
黑名单排除测试数据与远程编译基础设施，并递归处理子项目（devtools-frontend、angle、dawn）
的 `DEPS`。这一步经过五轮 CI 才齐：自带 CPython（`.gn` 的 `script_executable`）、
原生 tsc、libclang、7z、angle-metal 着色器缓存、devtools 的 esbuild、dawn 的 go 工具链、
clang-format（crubit 生成头文件）、以及只在 Windows / macOS 检出的 git 依赖
（gperf、perl、DirectX-Headers）。白名单每轮都会漏，所以最后改成了黑名单。

预计时长：实测 macos-15（3 核）50 分钟编到 13792/58208 步，约 275 步/分钟，整棵树
58208 步折合约 3.5 小时，加上末尾 ThinLTO 链接，单平台 5–8 小时。每段编译预算 290 分钟，
所以 macOS arm64 约 2 段，Intel 与 Windows（4 核）约 1–2 段；再加每段的收尾与恢复开销：
Windows 实测源码包解包 6.5 分钟（62.5 万个文件）、源码树 15 GB 打包成 3.0 GB 用 15 分钟、
上传约 2 分钟，所以每段大约 25 分钟不在编译上。三个平台并行，总计半天到一天。

可选 `sccache`：用 GitHub Actions 缓存作后端。缓存每个仓库只有 10 GB，一次全量构建的编译结果
远大于此，只能命中一部分，默认关闭。

首次 159 正式构建（2026-12-19 至 21）的实际段数：macOS arm64 4 段、macOS x86_64 6 段、
Windows x64 3 段，比上面的估算多，每段约 5 小时。

### 续编（resume_run_id）

某个平台编完了却在收集产物或打包时失败，不必从源码包重编。v0.10.2 的 Windows 内核就因此
重编了两轮（先是缺 `dxil.dll`，后是 GNU tar 把 `D:\` 当成远程主机），每轮约 15 小时。

- 编完但收集或上传产物失败时，该段会把编好的源码树打包成 `core-state-<平台>` 上传；
  没编完就失败时，保留的是上一段的接力状态。
- 接力状态只在编完时删除，失败的运行保留 3 天（artifact retention）。
- 修好打包或签名脚本、推送后：Actions → core build → Run workflow，`platforms` 只填失败的
  平台，`resume_run_id` 填失败的那次 run id。第 1 段跳过「下载源码包、打补丁、gn gen」，
  直接解包状态续编；编完时失败的情况下 ninja 无事可做，大约半小时进入收集产物。
- 状态里是已经打过补丁的源码树和 out 目录，只适合修打包、签名、上传类问题。补丁、
  gn 参数或 Chromium 版本变了，要留空 `resume_run_id` 从头编。

## 2. 客户端发版

`release.yml` 构建 macOS arm64（macos-15）、macOS x86_64（macos-15-intel）、Windows x64（windows-2022），
产物：

- `XiumBrowser_<版本>_aarch64.dmg`、`XiumBrowser_<版本>_x64.dmg`
- `xiumbrowser-<版本>-macos-arm64.app.tar.gz`(+`.sig`)、`xiumbrowser-<版本>-macos-x86_64.app.tar.gz`(+`.sig`)
- `xiumbrowser-<版本>-windows-x64-setup.exe`(+`.sig`)
- `latest.json`：平台含 `darwin-aarch64`、`darwin-x86_64`、`windows-x86_64`，地址指向本 release 的资产
- 内核包：`core/prebuilt.json` 列出的成品，改成本次版本号并签名（见第 1 节）
- server 包：调用 `server-release.yml`（`GITHUB_TOKEN` 创建的 release 不会触发它的 `release` 事件，
  所以不会重复构建），完成后把它的 `.sha256` 合并进 `SHA256SUMS`

发布为**正式 release**：`--prerelease=false --latest`。发布后实测
`https://github.com/wangwanjie/XiumBrowser/releases/latest/download/latest.json` 返回本版本、
各平台更新包地址可下载，否则工作流失败。v0.2.0 发成 pre-release 导致这个地址 404，在线更新失效。

Release 说明依次查找 `release-notes/<tag>.md`、`Distribution/release-notes/<tag>.md`，都没有时自动生成。

## 3. Secrets

| 名称 | 用途 | 缺失时 |
| --- | --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 更新私钥文件内容（`.sig`） | 不生成 `.sig`；`latest.json` 生成失败，发版失败 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 更新私钥口令 | 同上 |
| `APPLE_CERTIFICATE` | Developer ID Application p12 的 base64 | 降级为 ad-hoc 签名，summary 警告 |
| `APPLE_CERTIFICATE_PASSWORD` | p12 口令 | 同上 |
| `APPLE_SIGNING_IDENTITY` | 证书名，如 `Developer ID Application: …（X6B6C6U6QV）` | 自动从证书里找 |
| `APPLE_TEAM_ID` | `X6B6C6U6QV` | 默认 `X6B6C6U6QV` |
| `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER` | 公证（App Store Connect API 密钥，.p8 内容） | 改用 Apple ID；都没有则只签名不公证 |
| `APPLE_ID` + `APPLE_PASSWORD` | 公证（Apple ID + App 专用密码） | 同上 |

## 4. 正式发版步骤

1. 内核有更新时按第 1 节改 `core/prebuilt.json` 与 `agent/src/main.rs`。
2. 改好 `Cargo.toml` 的版本号、写 `release-notes/v<版本>.md`，推送到 main。
3. 推送 tag：`git tag v<版本> && git push github v<版本>`，或 Actions → release → Run workflow 填 tag。
4. 跑完后检查 release 页面与 summary：是否正式 release、`latest.json` 实测通过、内核包和 server 包齐全。

## 5. 测试触发器

`core-build.yml` 与 `release.yml` 都保留了 `push: branches: ["ci/core-**"]` / `["ci/release-**"]`，
推这种前缀的分支就能整套跑一遍，不用等工作流进默认分支（`workflow_dispatch` 只认默认分支上的工作流）。
它们是无害的：内核测试只把每段编译预算压到 75 分钟并可按分支名后缀挑单个平台
（如 `ci/core-test-windows-x64`），客户端测试发的是 tag 为 `ci-test-<run id>` 的**草稿** release
且不推 ghcr 镜像。测试完记得删掉草稿 release 和测试分支。
