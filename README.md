<p align="center">
  <img src="assets/AppIcon.png" width="128" height="128" alt="XiumBrowser">
</p>

<h1 align="center">XiumBrowser</h1>

<p align="center">反检测浏览器：每个环境独立的指纹、代理与存储，指纹伪装在 Chromium 内核的 C++ 层完成，单机即可使用，也可以自建团队服务器协作。</p>

<p align="center"><a href="README.en.md">English</a> · <a href="https://github.com/wangwanjie/XiumBrowser/releases">下载</a></p>

## 能力一览

| 能力 | 说明 |
|---|---|
| 独立环境 | 每个环境有自己的 UA / 机型（GPU、屏幕、核数、内存）、语言、时区、地理位置、代理出口和 Canvas / WebGL / 音频噪声种子；Cookie、缓存、扩展按环境隔离 |
| 内核级伪装 | 自编译的 Chromium 158，伪装写在 C++ 补丁里，主页面、Worker 与各类 iframe 读到的值一致 |
| 代理 | 每个环境一个本地中继，DNS 走上游，断线即断网；粘贴代理列表批量导入、经代理检测出口 IP 与国家，时区与语言可跟随出口 |
| 标签与批量 | 标签筛选、批量打开、批量设置代理、预热与自动化 |
| 自动化 | 本地 HTTP API（默认关闭）、Playwright / Puppeteer 示例，以及内置 MCP 服务，可由 Claude、Cursor 等 AI 助手操作环境 |
| 团队 | 可选的自建团队服务器：项目、权限、环境锁与审计；环境数据在本机加密后再上传，服务器无法解密 |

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

## 源码

XiumBrowser 基于 [Fury](https://github.com/furyteamtop/fury-antidetect-browser)（AGPL-3.0）二次开发，以相同许可证发布。每个版本的 Release 都附带对应的完整源码包 `xiumbrowser-<版本>-source.tar.gz`；Chromium 补丁序列为 BSD-3-Clause。

## 合理使用

仅用于隐私保护、QA 测试、广告验证、市场调研与合规的多账号管理。禁止用于欺诈、撞库、钓鱼等违法用途。
