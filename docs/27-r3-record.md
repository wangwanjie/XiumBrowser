# R3 工作台骨架｜交付记录

基线 `e12b015`（refactor/ui-workspace，含 R1）· 2026-12-17 · 任务 R3 · 用例 A05–A08。上游：[27-ui-refactor.md](27-ui-refactor.md) §2 R3–R5，[27a-workspace-design.md](27a-workspace-design.md) §1、§2、§5、§6。

## 改动边界

只改桌面前端 `desktop/src`；Tauri、Agent、服务端与 `api.ts` 未改，`api.ts` 仍是唯一适配点。先迁移环境页，其余页面只共享骨架与新令牌，页面内容留给 R5–R7。

| 提交 | 内容 |
| --- | --- |
| `1f3b0c9` 测试 | 模拟层支持纯数字行数（`?mock=149/150/151/2000`），补齐扩展、书签、团队、回收站页的列表命令 |
| `308cc8b` 配色与令牌 | 新增 `styles/tokens.css`：取图标 X 的靛蓝 `#5B6CFF` 与青色 `#2ED3B7`；表面、正文、交互、状态四组语义变量，深浅两套；控件边界 `--control-border` 与装饰线分开；统一动效时长与单一减少动效规则、高对比模式；保留 `--accent / --text-dim / --text-faint / --ok / --warn / --accent-dim` 旧别名。`workspace/contrast.ts` + `tests/contrast.test.ts` 直接读令牌文件复验对比度 |
| `8f4330c` 骨架与导航 | 导航 208 / 176 / 60（`workspace/layout.ts`），窄窗展开为覆盖层；工作组 + 可折叠「工具与管理」；项目行常驻 ⋯（右键、菜单键、Shift+F10）；标题行 52（页名 / 范围、命令、新建环境 ▾），勾选后只替换中间为 `BulkBar`；工具行 44（`ProfilesToolbar`）；底栏 28（`StatusFooter`）；`Popover` / `MenuButton`；`t`、`say` 按语言记忆；30 个新文案 × 18 种语言 |
| `6f0faac` 列表、列与虚拟化 | `workspace/columns.ts` 按表格容器实宽四档编排列，`<colgroup>` 表头表体共用，操作列按当前语言最长主动作预留；`workspace/virtual.ts` 固定密度行高 56 / 40 / 64、150 行阈值、按实际列数合并占位、锚点按键保留、数据减少夹紧；行尾主动作 + ⋯ 分组菜单；行组件记忆化；方向键 / Home / End、Shift 连选、⌘A；只读检查器 `Inspector` |
| `0dfb511` 键盘与覆盖层 | `workspace/overlay.ts`：Esc 只关最上层（未登记的旧对话框沿用自己的「点遮罩关闭」判定）、模态内 Tab 循环、焦点回触发项、触发行被卸载时按键找回；`Ask` 与 `CommandPalette` 接入；输入法组合中的按键只交给输入法；⌘F 聚焦搜索 |
| `5946073` 视图拆分与切页提速 | `useWorkspaceData`（结构共享、目录按需刷新、隐藏时暂停轮询）、`useBackgroundActivity`、`useUpdates`、`useProxyActions`、`AppNotices`；环境页常驻隐藏；其余页面与对话框 `React.lazy` + 空闲预取（预取后同步绘制）；派生值记忆化；扩展 / 自动化页先画缓存；时间格式化器缓存 |
| `318d087` 收尾 | 最窄档第二行显示来源与使用状态；覆盖导航时主区固定第二列；底栏贴底 |

`App.tsx`：2144 → 1105 行。

## 验收数据（同视口、简中深色、vite dev + `?mock`，§1.1 样本）

### A05 选择不移动表格（通过）

| 视口 | 步骤 | 表格上沿 y | 可用宽 / 内容宽 | 完整行数 | 主动作可见 |
| --- | --- | ---: | ---: | ---: | --- |
| 1280 × 800 | 基线 选 0 / 1 / 12 | 116 / 164.5 / 164.5 | 1014 / 1014 | 9 / 8 / 8 | 是 |
| 1280 × 800 | R3 选 0 / 1 / 12 / 展开更多 / 关闭 | 96（五步相同） | 1030 / 1030 | 11 | 是 |
| 900 × 560 | 基线 选 0 / 1 / 12 | 155.5 / 241.5 / 241.5 | 634 / 756 | 3 / 2 / 2 | 否（右沿 825 被裁切） |
| 900 × 560 | R3 选 0 / 1 / 12 / 展开更多 / 关闭 | 96（五步相同） | 814 / 814 | 7 | 是 |

上沿变化 0 px（≤1）；完整行 11 ≥10、7 ≥6；无横向滚动。

### A06 虚拟列表（通过）

149 / 150 / 151 / 2000 行各跑：开头、滚到底、中段 scrollTop=4321、切紧凑 / 舒展 / 默认、静置 15.5 s（三轮刷新）、按名称排序、搜索缩小结果。全部步骤视口内断带采样 0、行号错位 0。149/150 整表渲染，151/2000 只挂载 20–33 行。中段顶部环境 `local:id-78` 在紧凑（3086）、舒展（4938）、默认（4321）、三轮刷新、改排序后保持不变；筛选使行数减少时 scrollTop 夹紧到新的最大值。换项目回顶、选择与焦点按键定位另见 `tests/workspace.test.ts`。p95「输入到结果绘制」需在指定测试机原生测量（见待验证）。

### A07 键盘与覆盖层（通过，输入法见待验证）

⌘F 聚焦搜索；↓↓ 从第一行名移到「演示站点-3」；Tab 到 ⋯、Enter 打开菜单首项「编辑」、↓ 到「复制」、Esc 关闭且焦点回 ⋯；End → 删除 → Enter 打开 `alertdialog`，初始焦点「取消」，Tab 在框内循环，Esc 只关确认框、焦点回 ⋯、删除请求 0 次；⌘K 打开面板、Esc 关闭、焦点回原处；覆盖式检查器上再开编辑器，第一次 Esc 只关编辑器（检查器仍在），第二次关检查器，焦点回行名；设置对话框 Esc 关闭、焦点回齿轮。输入法组合中（CDP `imeSetComposition`）搜索框显示 `yan` 但不筛选（12 行不变），组合中的 Enter（keyCode 229）不提交，命令面板组合中的 Esc 不关闭面板。

### A08 主题、语言、缩放、减少动效（通过）

17 个组合（简中 / 英 / 德 / 阿 × 1280×800、900×560；浅色；跟随系统深浅；1280×800 的 125%（CSS 1024×640）与 150%（853×533，含阿拉伯文浅色）；900×560 的 125%）：均无横滚、主动作可见、标题可见、标题行 / 工具行 / 行按钮 / 导航无文字裁切。实测对比度：表头深 / 浅 6.87 / 6.00，主按钮 8.90 / 6.01，次级文字 6.87 / 6.00（基线 3.79 / 4.10 与 3.81:1）。阿拉伯文 `dir=rtl`，导航在右侧，出口 IP `direction:ltr`。减少动效时菜单 `animation-name:none`、过渡 0.01 ms、`document.getAnimations()` 为空。`npm test` 的对比度测试覆盖全部表面与选中行。

### 切页耗时（点击导航到新视图绘制完成，42 次 / 组）

生产构建（React 生产包，仅把源码中的 `import.meta.env.DEV` 定义为真以保留模拟层），Chrome headless，Apple Silicon：

| 样本 / CPU 降速 | 基线中位 / p95 | R3 中位 / p95 | 回到环境页（基线 → R3） |
| --- | ---: | ---: | ---: |
| 12 行 / 1× | 14 / 22 ms | 13 / 21 ms | 16 → 14 ms |
| 151 行 / 1× | 41 / 63 ms | 15 / 20 ms | 61 → 16 ms |
| 151 行 / 4× | 149 / 177 ms | 24 / 28 ms | 153 → 25 ms |
| 2000 行 / 4× | 152 / 183 ms | 26 / 119 ms | 162 → 26 ms |

开发模式（vite dev，StrictMode）151 行 / 1×：中位 89 → 24 ms，p95 248 → 33 ms，回到环境页 142 → 24 ms。2000 行时 p95 剩下的是扩展页自身把 2000 个目标渲染成列表（119 ms，基线 121 ms），属于 R7 扩展页改造。

静置 30 s（151 行，生产构建 4×）：主线程忙碌 223 → 118 ms，最长任务 16 → 9 ms，设备目录与代理摘要请求 9 → 1 次。开发模式 1×：忙碌 1106 → 232 ms，>50 ms 长任务 9 → 1 个。

### 原生窗口

`tauri dev`（本机模式真实数据，只查看、未开关任何环境）：1280×800 与 900×560 下字体为 PingFang、导航与标题行按预算排布、表格无横滚、主动作与 ⋯ 可见、底栏显示 Agent 正常与内核就绪。截图 `/tmp/xb-r3/shots/native-1280.png`、`native-900.png`。期间屏幕上出现一个名为「agent-after」的钥匙串授权框（非本次启动的进程，签名标识不符），未处理。

## 证据文件

截图：`/tmp/xb-r3/shots/`——`base-*`（基线）、`after-1280x800-sel{0,1,12}.png`、`after-900x560-*`、`b3-inspector-*`、`a08-*`（语言 / 主题 / 缩放）、`page-*`（其他页面深浅）、`nav-overlay-900.png`、`native-*`。脚本：`/tmp/xb-r3/{a05,a06,a07,a08,perf,idle,pages}.mjs`（puppeteer-core 装在仓库外）。

## 待验证与已知限制

- 输入法：用 CDP 模拟组合；WKWebView / WebView2 下真实拼音与注音输入需原生手测。
- A06 的「30 次输入到结果绘制 p95」需在指定测试机原生采集；本记录只给 headless 数据。
- 原生 125% / 150% 缩放、Windows WebView2、高对比模式未实机验证。
- 检查器为只读首版：设备、授权与最近操作段待 R4 / R5 补数据来源。
- 提示区（`AppNotices`）位置与分级未改，按 R4 重做；活动中心未做。
- 扩展页在 2000 行时仍慢（页面内部，R7）。

## 合并注意

与并行分支共同改动的文件：`App.tsx`（大幅重排：数据、更新、代理检测、提示区移出到 hooks 与 `AppNotices`；视图改为懒加载；R2 的 proxyDiagnostics / redact、订阅分组的 groupSuffix、`useNativeMenu` 调用需按新位置重放）、`Sidebar.tsx`（重写，视图顺序常量为 `WORK` / `TOOLS`，主线若已移到 `views.ts` 需合并为一处；导航按钮带 `data-view`）、`styles.css`（删去令牌块、替换写死的颜色）、`i18n.ts` 与 18 个语言文件（末尾追加 30 个键）、`components/Icon.tsx`（新增图标）、`ExtensionsView.tsx` / `AutomationsView.tsx`（仅加缓存与轮询比较）、`ProfileListStates.tsx`、`Ask.tsx`、`CommandPalette.tsx`、`when.ts`、`dev/tauriMock.ts`。`ProxyForm.tsx`、`NetworkReport.tsx`、`ProfileDialog.tsx`、`Proxies.tsx`、`MihomoImport.tsx`、`api.ts` 未改，只在 App 中改为懒加载引用。

## 回退

按提交逆序回退即可；每批独立，数据与存储格式未改。新增的本地偏好键：`xiumbrowser.nav.collapsed.v1`、`xiumbrowser.nav.tools.v1`、`xiumbrowser.density.v1`，读取失败回到默认。
