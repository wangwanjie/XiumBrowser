<p align="center">
  <img src="assets/icon.png" width="128" height="128" alt="XiumBrowser">
</p>

<h1 align="center">XiumBrowser</h1>

<p align="center">反检测浏览器：每个环境独立的指纹、代理与存储，指纹伪装在 Chromium 内核的 C++ 层完成，单机即可使用，也可以自建团队服务器协作。</p>

<p align="center"><a href="README.en.md">English</a> · <a href="https://github.com/wangwanjie/XiumBrowser/releases">下载</a> · <a href="docs/19-guide.md">使用指南</a></p>

> XiumBrowser 是个人维护的开源版本，非商用、不盈利。没有付费版、没有按环境收费、没有遥测；源码与每个版本的构建产物都公开在本仓库。

## 上游与改进

XiumBrowser 基于 [Fury Browser](https://github.com/furyteamtop/fury-antidetect-browser)（作者 Bogdan Shapovalov 与 Fury authors，AGPL-3.0-or-later）二次开发，感谢上游团队的工作。Fury 的版权与许可声明按许可证要求保留在 [NOTICE](NOTICE) 与 [LICENSE](LICENSE) 中，本项目与上游团队没有隶属或背书关系。相对上游的主要改进：

- 中文化：界面与文档以简体中文为主，并保留英文版 README
- 品牌与数据源独立：全量改名，更新检查、内核下载与团队服务器都指向本项目自己的发布源
- 客户端在线更新：启动后与定时检查，弹窗展示更新说明，支持安装并重启、稍后提醒、跳过此版本
- 构建与发布：客户端在 GitHub Actions 上构建、签名与公证；内核直接使用上游发布的成品（Intel Mac 为自编），核对哈希并重新签名后随版本分发，附 SHA256SUMS
- 代理：链式代理支持 Mihomo 前置节点接 HTTP / SOCKS5 出口，多个环境共用同一入口进程；编辑环境时可直接选择已保存的链式线路
- 项目与备份：项目支持全部导出，并可按文件夹批量导入
- 稳定性与提示：渲染崩溃时窗口说明原因，登录被拒绝时按错误码给出说明

## 能力一览

| 能力 | 说明 |
|---|---|
| 独立环境 | 每个环境有自己的 UA / 机型（GPU、屏幕、核数、内存）、语言、时区、地理位置、代理出口和 Canvas / WebGL / 音频噪声种子；Cookie、缓存、扩展按环境隔离 |
| 内核级伪装 | 打过补丁的 Chromium 159，伪装写在 C++ 层（[core/patches](core/patches/)），主页面、Worker 与各类 iframe 读到的值一致 |
| 代理 | 每个环境一个本地中继，DNS 走上游，断线即断网；粘贴代理列表批量导入、经代理检测出口 IP 与国家，时区与语言可跟随出口；支持 Mihomo 订阅与链式代理 |
| 标签与批量 | 标签筛选、批量打开、批量设置代理、预热与窗口同步 |
| 导出与备份 | 单个项目或全部项目加密导出，换机器或升级前一键备份，导入时整文件夹恢复 |
| 自动化 | 本地 HTTP API（默认关闭）、Playwright / Puppeteer 示例，以及内置 MCP 服务，可由 Claude、Cursor 等 AI 助手操作环境 |
| 团队 | 可选的自建团队服务器：项目、权限、环境锁与审计；环境数据在本机加密后再上传，服务器无法解密 |

同一个环境每次读取得到**相同**的 Canvas 哈希：噪声是确定性的。指纹在两次调用之间变化，等于告诉检测方硬件在眼前变动，比不伪装更显眼。

## 下载与安装

到 [Releases](https://github.com/wangwanjie/XiumBrowser/releases) 下载对应平台的文件：

| 平台 | 应用 | 浏览器内核 |
|---|---|---|
| macOS Apple 芯片 | `XiumBrowser_<版本>_aarch64.dmg` | `xiumbrowser-core-<版本>-macos-arm64.tar.xz` |
| macOS Intel | `XiumBrowser_<版本>_x64.dmg` | `xiumbrowser-core-<版本>-macos-x86_64.tar.xz` |
| Windows x64 | `xiumbrowser-<版本>-windows-x64-setup.exe` | `xiumbrowser-core-<版本>-windows-x64.tar.xz` |
| Linux（团队服务器） | `xiumbrowser-server-<版本>-linux-{x86_64,aarch64}.tar.gz` | — |

- macOS 版本经 Apple 公证，打开 DMG 拖入「应用程序」即可。
- 首次启动时应用会提示下载浏览器内核，点一下即可；内核包带签名，校验不通过不会安装。
- Windows 安装包暂未做代码签名，SmartScreen 提示时点「更多信息 → 仍要运行」。
- 每个文件都附有 `SHA256SUMS` 校验值。
- 应用内可检查更新；更新包同样校验签名后才安装，有环境打开时不会自动重启。

详细安装步骤见 [docs/15](docs/15-install.md)，安装后的用法（环境、代理、从其他反检测浏览器导入、团队与邀请）见 [docs/19](docs/19-guide.md)。

## 运行方式

| | 需要部署 | 适合 |
|---|---|---|
| **单机** | 无 | 个人使用，环境与代理只在本机 |
| **团队（自建）** | 一个服务端程序 + PostgreSQL | 小团队协作 |

**单机是默认方式**：不需要账号、注册或数据库，反检测相关的能力在单机下完整可用，团队层不影响指纹。需要协作时，按 [docs/13](docs/13-self-hosting.md) 在任意 VPS 上部署团队服务器。

## 架构

```
desktop (Tauri)  ──socket──▶  agent (Rust)  ──spawn──▶  core (Chromium 分支)
     │                           │                        经本地中继出网
     └──HTTPS──▶ server（可选：团队）
```

- **core**：Chromium 159 分支，伪装全部在 C++ 补丁里，不注入 JavaScript
- **agent**：唯一持有解密后秘密的组件，负责代理中继、启动内核与本地自动化 API
- **server**：组织、项目、权限与环境锁；从不生成指纹，也无法解密环境数据
- **desktop**：Tauri 桌面端，安装包体积小

细节见 [docs/01](docs/01-architecture.md)。

## 从源码构建

```bash
git clone https://github.com/wangwanjie/XiumBrowser && cd XiumBrowser
cargo build --release
```

```bash
cd desktop && npm install && npm run app:build
```

内核通常不用编译：发布所用的成品列在 [core/prebuilt.json](core/prebuilt.json)，应用内点下载即可。需要自编时，在 Apple M5（10 核、16 GB）上用 `macos-arm64-lowmem` 配置实测约 2 小时 42 分钟，源码与一个构建目录约 39 GB。步骤见 [docs/03](docs/03-chromium-fork.md)。

## 本地运行

启动本地守护进程（单机版的全部功能都在这里）：

```bash
cargo run -p xiumbrowser-agent -- serve
```

内核不在 agent 旁边时指定路径：

```bash
XIUMBROWSER_CORE=/path/to/Chromium cargo run -p xiumbrowser-agent -- serve
```

不经存储直接用某个设备画像启动，查看伪装效果：

```bash
cargo run -p xiumbrowser-agent -- launch shared/personas/windows-11-rtx4060-1920x1080.json --proxy socks5://user:pass@exit.example:1080 --timezone Europe/Berlin
```

## 自动化

- **本地 API**：在「设置 → 数据 → 本地 API」中开启（或启动 agent 时设置 `XIUMBROWSER_API_PORT`），一个 Bearer 令牌即可创建、修改、删除、打开与关闭环境。[examples/](examples/) 里有 curl、Playwright、Puppeteer 示例，以及「逐个环境执行任务、失败也不留下打开的浏览器」的批处理脚本。
- **MCP 服务**：侧边栏「AI 助手」中点击连接，Claude Desktop、Cursor、Claude Code 等 MCP 客户端即可用自然语言创建环境与代理、打开网页、点击输入、截图和预热。服务端是随安装附带的 `xiumbrowser-agent mcp`；代理密码不会发送给助手。
- **扩展**：从应用内给环境安装 `.crx`、内置目录或 Web Store ID，扩展包经该环境自己的代理下载；克隆环境后扩展 ID 不变。
- **域名名单**：每个环境的黑名单由中继执行（DoH 也绕不过）；首行写 `@allow-only` 即变为白名单。

## 自行验证

```bash
cd tools/detect-suite && python3 -m http.server 8791
```

分别用普通 Chrome 和 XiumBrowser 打开 `http://127.0.0.1:8791/probe.html` 并对比结果；`xiumbrowser-detect diff` 显示差异，`xiumbrowser-detect gate` 按发布标准检查、失败时返回非零，可直接接入 CI（见 [tools/detect-suite](tools/detect-suite/README.md)）。[`status.html`](tools/detect-suite/status.html) 是仓库内最近一次实测结果的页面。

## 文档

| 文档 | 内容 |
|---|---|
| [01 架构](docs/01-architecture.md) | 组件、进程与部署形态 |
| [02 指纹面](docs/02-fingerprint-surface.md) | 每个检测向量、所在位置与补丁位置 |
| [03 Chromium 分支](docs/03-chromium-fork.md) | 构建、补丁管理与升级 Chromium |
| [05 代理与网络](docs/05-proxy-networking.md) | 中继设计、DNS、WebRTC 与防泄漏 |
| [06 环境同步](docs/06-profile-sync.md) | 数据包格式、加密、锁与冲突 |
| [07 检测基线](docs/07-detection-baseline.md) | 测试工具与可度量的通过标准 |
| [13 自建服务器](docs/13-self-hosting.md) | 部署团队服务器 |
| [14 团队服务器](docs/14-team-server.md) | 账号、设备登记与权限模型 |
| [15 安装](docs/15-install.md) | 面向普通用户的安装说明 |
| [19 使用指南](docs/19-guide.md) | 安装后的日常用法 |

部分文档为俄文原稿，中文化在逐步进行。

## 参与

问题与建议请提交到 [Issues](https://github.com/wangwanjie/XiumBrowser/issues)，提交补丁前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

- 除下列目录外，代码以 **AGPL-3.0-or-later** 发布，见 [LICENSE](LICENSE)。
- `core/patches/` 中的 Chromium 补丁序列为 **BSD-3-Clause**，`shared/` 为 **Apache-2.0**。
- 版权声明与第三方组件说明见 [NOTICE](NOTICE)。每个版本的 Release 都附带对应的完整源码包 `xiumbrowser-<版本>-source.tar.gz`。

## 合理使用

仅用于隐私保护、QA 测试、广告验证、市场调研与合规的多账号管理。禁止用于欺诈、撞库、钓鱼等违法用途，详见 [ACCEPTABLE_USE.md](ACCEPTABLE_USE.md)。
