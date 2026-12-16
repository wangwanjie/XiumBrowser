# R8 跨窗口与官网｜交付记录

基线 `2ba2339`（refactor/ui-workspace，含 R1–R3）· 2026-12-17 · 任务 R8 · 用例 A20。上游：[27-ui-refactor.md](27-ui-refactor.md) 任务表 R8、§3 A20、§4；[27a-workspace-design.md](27a-workspace-design.md) §1 导航、官网一行；[27-r3-record.md](27-r3-record.md) 的配色与令牌。

## 改动边界

只改 Agent 的窗口名称（`agent/src/dock.rs`、`ipc.rs`、`main.rs`）与官网（`site/`）。内核未重编，内核侧问题写成补丁建议；桌面前端、Tauri、服务端未改，没有新增客户端文案。

| 提交 | 内容 |
| --- | --- |
| `1d8c06f` Agent | `dock::window_label`：交给内核 `window.profileName` 的名称超出徽标宽度预算（22 个单位，半角 1、全角 2）时改为中间省略，结尾约占 40%，两端尽量在分隔符处断开；`ipc.rs` 启动环境与 `main.rs` 的 `launch --profile-name` 都改用它。Dock 副本目录名仍用 `display_name` 全名。新增单测 |
| `724baea` 官网 | 首屏示例改为 R3 工作台；配色换成客户端令牌；下载区按平台分卡并接 GitHub 发布；新增简体中文 |

## A20 原生：窗口标识（Agent 侧通过，内核侧见补丁建议）

**做法。** 隔离安装：`XIUMBROWSER_HOME=/tmp/xb-r8-home`、`XIUMBROWSER_SOCKET=/tmp/xb-r8.sock` 启动本分支的 `xiumbrowser-agent serve`，内核用 `cp -c` 克隆自已安装的 `core.noindex`（Chromium 158.0.8127.89）。经 IPC 新建两个允许直连（`allow_no_proxy`）的临时环境「商店验收-US-East-Long-Name-1」「…-2」，persona `macos-m5-1470x956`，打开后把两个窗口排成上下两条，宽 900 与 560（最窄）。用户真实环境（Claude-2、Claude-New）在另一个数据目录与另一个套接字下，未触及。

| 位置 | 基线 | R8 |
| --- | --- | --- |
| 标签页条徽标（0905，180 px 尾部省略） | 两个窗口都是「商店验收-US-East-Long-N…」 | 「商店验收-US-…Name-1」「商店验收-US-…Name-2」，900 与 560 宽一致 |
| Dock 标签（副本目录名） | 悬停分别为两个全名 | 不变，全名 |
| 「窗口」菜单 | 页面标题（如「XiumBrowser」），无环境名 | 同左（内核问题） |
| 辅助功能窗口标题（Mission Control 读取） | 「XiumBrowser - Chromium」 | 「xiumbrowser.invalid - 网络错误 - Chromium」，无环境名（内核问题） |

结论：徽标与 Dock 已与环境名称一一对应；macOS 窗口标题不含环境名、且带出「Chromium」，需改内核。Windows 任务栏 / Alt+Tab 未实机验证。

**收尾。** 两个环境已停止、删除并从回收站清除（`profiles.list` 与 `profiles.trash` 均为空）；Agent 已退出；`dock.noindex` 下残留的一个副本已 `lsregister -u` 后随数据目录一并删除，`lsregister -dump` 中 `xb-r8-home` 为 0 条。期间出现三次钥匙串授权框，均来自本次启动的 `xiumbrowser-agent`（读取已有的 `cn.vanjay.XiumBrowser.agent` 条目），点「允许」（非「始终允许」）。

## A20 官网（通过）

结构保留 `build.py` + `copy.json` + `index.html` 的单模板多语言方案。

- **首屏示例与客户端一致**：导航「工作 / 项目 / 工具与管理」、标题行「环境 / 全部环境 7 · ⌘K 命令 · + 新建环境」、搜索框、环境表（名称带标签、代理与出口 IP、状态、上次打开、行尾常驻主动作「打开 / 关闭」与 ⋯）、底栏「Agent 正常 · 内核就绪」、右侧只读检查器（选中环境向网站声明的设备，三种 persona 轮换）。窄屏按客户端分档收起：≤1100 去「上次打开」，≤900 去导航，≤680 去代理列、检查器移到下方、状态并入名称第二行（与客户端最窄档一致）。
- **配色**：退役橙色，换成 `tokens.css` 深色一套（表面、`--dim #95a1b4`、主按钮 `#a6afff` 配 `#101423`、成功 `#57dabb`、警告 `#f7c06b`），品牌靛蓝 / 青绿只用于标识与首屏光晕。
- **下载**：三张卡片 macOS · Apple Silicon、macOS · Intel（DMG）、Windows · x64（NSIS）。加载后取最近 10 个发布，每个平台找最新一个带对应安装包的发布（DMG 按 `aarch64|arm64` 与 `x64|x86_64` 区分，`.exe` 排除内核包），按钮换成直链并写「版本 · 大小 · 文件名」；没有该平台的包时显示原因，按钮降为次级样式「全部发布」。能确定时标出「适合这台电脑」（Windows 看平台；Mac 用 `userAgentData` 的架构，Safari / Firefox 不标）。首屏「下载」改为跳到下载区。实测当前发布 v0.1.0：两张 macOS 卡片得到直链（16 MB / 17 MB），Windows 显示缺包说明。
- **语言**：新增简体中文（163 个键全量翻译，术语与客户端一致：环境、代理、内核、回收站）；`build.py` 用 `LANGUAGES` 列表生成、逐语言校验键与英文一致；切换按钮 Eng / Рус / 中文；记住的值未知时回退英文（实测写入 `xx` 后显示英文）；`<html lang>` 中文用 `zh-CN`；切换语言后停在同一段（在下载区切换，段首位置 76 → 75 / 76 px）。
- **减少动效**：`prefers-reduced-motion: reduce` 下检查器 4.3 s 内不轮换（MacIntel → MacIntel，不减少时变为 Win32），`scroll-behavior: auto`，过渡时长 0 s。

| 宽度 | 语言 | 横向溢出 | 超出视口的元素 |
| --- | --- | --- | --- |
| 1440 × 900 | en / ru / zh | 无（scrollWidth = 1440） | 0 |
| 390 × 844 | en / ru / zh | 无（scrollWidth = 390） | 0 |

`python3 site/build.py --check`：Chromium 158.0.8127.89、52 个补丁、34 个 persona、闸门 13 项。

## 证据文件

`/tmp/xb-r8/shots/`：
- 原生：`native-base-full.png`、`native-base-900.png`（基线徽标相同）、`native-after-900.png`、`native-after-560.png`（R8 徽标不同）、`dock-base-{1,2}.png`、`dock-after-{1,2}.png`。
- 官网基线：`site-base-en-1440x900.png`、`site-base-en-390x844.png` 及 `-download`。
- 官网 R8：`site-after-{en,ru,zh}-{1440x900,390x844}.png`（首屏）、`-full.png`（整页）、`-download.png`；`site-after-{en,zh}-390-window.png`、`-390-download.png`（手机元素截图）；`site-after-switch-ru-download.png`。

脚本：`/tmp/xb-r8/{ipc.py,arrange.sh,move.swift,site.mjs,crop.mjs,base.mjs}`，结果 `/tmp/xb-r8/site-after.json`。

## 内核补丁建议（未重编）

1. **0905 徽标改中间省略并给出全名提示**：`badge->SetElideBehavior(gfx::ELIDE_MIDDLE)`，`SetTooltipText` 设为完整名称。届时 Agent 侧的 `window_label` 可只在旧内核上生效（按 `core.release` 判断），或保留作双保险。
2. **名称与徽标分开两个键**：新增 `window.profileBadge`（短标签）与可选 `window.badgeColor`（Agent 按环境 id 派生的稳定色），`window.profileName` 继续给标题与 Windows 任务栏用全名。现在 Agent 只能给一个值，所以 Windows 的窗口标题与任务栏分组名也会是中间省略后的名称。
3. **0904 在 macOS 上没有生效**：已安装内核的「窗口」菜单只显示页面标题，辅助功能标题为「页面 - Chromium」。需要查 158 中 macOS 窗口标题的来源（`include_app_name` 为假的路径、`BrowserView` 的辅助功能标题），把环境名接到这两处；同时「Chromium」是品牌残留，应改为 XiumBrowser 或去掉。

## 待验证与已知限制

- Windows：任务栏分组名、缩略图、Alt+Tab 与 NSIS 下载卡片未实机验证；当前发布还没有 Windows 安装包。
- 中间省略保证的是「末尾不同」的名称可区分；两个名称只在中间一段不同（如「店-AAAA-US-…-1」与「店-AAAA-EU-…-1」）时仍可能相同，需要补丁建议 1 或 2。
- 预算 22 按 macOS 系统字体实测估算；Windows 字体与缩放下的徽标宽度未测。
- 官网仍只有深色；中文为人工翻译初稿，建议母语审读。手机宽度下首屏头部隐藏了「下载」按钮（沿用原设计），下载入口为首屏主按钮。
- 官网未部署。

## 回退

两个提交互相独立，按需 `git revert`。Agent 侧回退后徽标恢复尾部省略；官网回退后恢复英俄两种语言与原配色。数据与存储格式未改。
