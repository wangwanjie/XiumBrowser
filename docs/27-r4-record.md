# R4 数据刷新与活动｜交付记录

基线 `2ba2339`（refactor/ui-workspace，含 R1–R3、R2、订阅分组、原生菜单）· 2026-12-17 · 任务 R4 · 用例 A09–A11。上游：[27-ui-refactor.md](27-ui-refactor.md) R4 行、§1.2 第 4、5 条、§2「R3–R5」第二、三条、§3 A09–A11；[27a-workspace-design.md](27a-workspace-design.md) §1「检查器 / 活动」、§2.3「反馈与活动中心」、§6 读屏。

## 改动边界

桌面前端为主；服务端与 Tauri 壳只为「共享给我的带锁」各改一处（见下）。Agent 未改，`api.ts` 未改，5 秒锁刷新与 `shell_state` 重启 Agent 的职责保留。`App.tsx` 1127 → 1076 行。

| 文件 | 内容 |
| --- | --- |
| `workspace/requestScope.ts`（新） | 分区键（会话代次 + 资源种类 + 来源 + 项目）；`createRefresher`：同一分区同时一轮，定时轮询并入在途一轮，手动刷新排在其后并合并；`accepts` 代次与分区核对；`sessionChanged`（启动时账号从未知到已知不算换会话）；`classifyFailure`（401 注销、403/404 失去权限、其余瞬时）；`snapshotAfterFailure` 带时间旧快照；`looksLikeWake` 睡眠检测；`createCoalescer` 合并调度；统计（发出、合并、丢弃） |
| `workspace/batches.ts`（新） | 批次与逐项状态（待处理 / 进行中 / 完成 / 失败 / 跳过 / 取消，相加恒等于目标数）；`runBatch`：每项派发前重读批次，串行首错暂停，代理检测并发 3 不暂停；「只重试失败项」只取失败项，「继续剩余」只取待处理项，已完成项不再派发；`cancelPending` 只改未派发项；分组「进行中 / 需处理 / 已结束」；历史上限 30，先丢已结束的 |
| `workspace/notices.ts`（新） | 系统活动分类与放置：Agent 断连 > 内核缺失为阻断项，全局只占一条并给出「另有 n 项」；内核偏旧 / 下载、应用更新、服务器更新、Agent 已恢复进活动中心；Agent 恢复时间的推进与收敛 |
| `hooks/useWorkspaceData.ts` | 按上面的分区重写刷新：列表 + 项目计数、共享、壳探测、目录四个分区互不阻塞；返回时核对，过期结果连错误一起丢弃；会话身份在渲染期推进代次（当帧即不显示旧数据），effect 中清空行、共享、项目、范围、目录、最新快照并重置所有分区；瞬时故障保留同范围旧快照并标记 `stale`，401/403/404 立即清空；壳探测单独失败不影响列表；隐藏时列表暂停、壳探测降到 30 秒；回到前台、获得焦点、网络恢复、定时器检测到睡眠时安排一次合并刷新；共享可单独重试（`refreshShared`）；`freshness`（加载中 / 数据时间 / 失败原因）、`sessionKey`、`refreshStats` |
| `hooks/useActivity.ts`（新） | 活动中心状态：批次（内存，不落盘）、执行器、进度回调与行内错误；`sessionKey` 变化时整体清空，在途批次在下一项前停止 |
| `hooks/useProfileOps.ts` | 单项失败改为行内错误（缺代理附「打开代理设置」），不再写顶部错误栏；批量打开 / 关闭交给活动中心，逐项按最新快照判定，轮到时状态已变计为跳过并写明原因；每项完成只请求一次合并刷新；已在进行中批次里的环境不重复加入 |
| `hooks/useProxyActions.ts` | 新增 `checkMany`：批量检测作为活动中心的一个批次（并发 3），失败原因已脱敏 |
| `hooks/useProjectTransfer.ts`、`launchNotice.ts`（新） | 从 App 原样移出的项目导出 / 导入与启动限制文案（让 App 不再增长） |
| `components/workspace/ActivityPanel.tsx`（新） | 活动面板：与检查器共用右侧位置（并排 / 覆盖规则相同，互相切换各自保留上下文）；分组显示系统活动与批次；批次卡片：计数、进度、默认列出失败 / 跳过 / 进行中项及原因，可展开全部；「只重试失败项」「继续剩余」「取消剩余」「移除」；点失败项名字定位到那一行；读屏单一 `role=status` 汇总 |
| `components/workspace/SystemActivity.tsx`（新） | 系统活动的共享状态与卡片（内核下载 / 更新、应用更新与安装进度、服务器更新、Agent 断连「重新检查」与「已恢复」），全局提示区与活动面板共用，按钮与原提示条一致 |
| `components/workspace/AppNotices.tsx` | 只留：账号恢复等安全提醒（始终可见、可处理）、一条阻断提示与「活动中心另有 n 项」、同步输入、养号与计划、非行级的提示与错误 |
| `components/workspace/StatusFooter.tsx` | 最近一次刷新失败时显示「刷新失败 · 数据为 hh:mm」并可点击重试；批次逐项进度「正在打开 3/5」；「n 项需处理」可打开活动中心 |
| `components/workspace/TitleRow.tsx`、`Icon.tsx` | 标题行「活动 n」入口（徽标为进行中与需处理数，进行中时图标脉动，减少动效时静止） |
| `components/ProfileTable.tsx` | 行内错误显示在状态列第二行（最窄一档在名称第二行），缺代理时可点去修，× 关闭；表格上下文带 `stale` |
| `components/ProfileListStates.tsx` | 范围切换后数据未到时显示「正在加载」而不是「没有环境」；共享失败但有旧行时照常显示行并在上方说明、单独重试 |
| `components/workspace/BulkBar.tsx` | 批量打开 / 关闭不再占用全局 busy，执行期间界面仍可操作 |
| `components/Proxies.tsx` | 可选 `onCheckMany`：批量检测交给活动中心，本页按回调显示「检测中 n/m」 |
| `profileActions.ts` | `ActionContext.stale`：显示旧快照时他人持锁的行不给接管，主动作改为刷新，原因 `row.staleLock` |
| `App.tsx` | 接入以上模块；会话变化时关闭网络诊断、编辑草稿、批量创建、Cookie、扩展、养号、共享对话框、检查器与提示；右侧位置在检查器与活动面板间切换 |
| `server/src/shares.rs`、`sign_in_tests.rs` | 共享给我的列表带上锁（见下）；新增测试 |
| `desktop/src-tauri/src/commands.rs` | `shared_with_me` 读取可选的 `lock` 并按团队列表同样的形状传给界面 |
| `i18n.ts`、`locales/*.ts` | 35 个新键 × 18 种语言 |
| `dev/tauriMock.ts` | R4 场景参数（见文件头）与运行时控制 |
| `tests/requestScope.test.ts`、`activity.test.ts`、`notices.test.ts`（新） | 18 项新测试 |

## 共享给我的带锁（R1 遗留）

成本低，已接通。服务端 `shared_with_me` 在原查询上加两个 LEFT JOIN（`profile_locks` 按主键、`users` 取持锁人邮箱），返回可选的 `lock`，无人持锁时不序列化该字段；`profile_locks` 的行级策略自 0008 起已允许被授权人读取，`users` 无策略。桌面壳 `Row.lock` 带 `#[serde(default)]`：旧服务器不返回该字段时按「无锁」处理，行为与以前相同。界面无需改动，`profileState` 对共享来源本来就按锁判断。

验证：在临时 Postgres 16（非超级用户、库属主，与 `rls_tests` 要求相同）上执行全部迁移，以授权人身份写锁、以被授权人身份执行新查询，取到持锁人、邮箱、机器名与时间。新加的 `sign_in_shared_with_me_carries_the_lock` 在设置 `DATABASE_URL` 时运行；本机 colima 的端口转发不可用，cargo 下该测试按约定跳过。

## 验收数据（vite dev + `?mock`，1280×800，简中深色；同一模拟层分别跑基线 `2ba2339` 与 R4）

### A09 轮询隔离（通过）

| 场景 | 基线 | R4 |
| --- | --- | --- |
| 先选「产品验收」（列表请求 3 s），0.3 s 后选「本地调试」，A 最后**成功**返回 | 标题「本地调试」下显示 6 行团队环境（A 的数据） | 只显示本地调试 6 行；丢弃 1 个过期响应 |
| 同上，A 最后**失败**返回（504） | 顶部错误栏「Request failed (504)」 | 无错误、无旧快照提示；丢弃 1 个过期响应 |
| 共享接口失败 6 s 后 | 共享行消失，只剩失败说明 | 保留上次的行，上方说明原因并可重试 |
| 共享「重试」 | 共享 1 次 + 列表 1 次 | 共享 1 次、列表 0 次 |
| 旧账号发出 3 s 慢刷新后注销，以另一组织的账号登录 | 新账号下显示旧账号的 12 行，直到下一轮轮询 | 登录后 0.6 s 与 4 s 都只显示新账号的 3 行；旧响应确实迟到（模拟层计 1 次）并被丢弃；勾选、检查器、活动历史已清空 |

静置 60 s 命令数（12 行样本）：基线 105、R4 105，组成相同（列表、项目、壳、共享各 12 次）。R4 只把它们拆成互不阻塞的分区，静置时没有合并或丢弃。

### A10 活动中心与批次（通过）

开 5 个（回归检查-2、环境-5、环境-6、环境-7、环境-8），环境-6 首次启动失败：

| 步骤 | 计数（完成 / 失败 / 待处理） | 启动请求顺序 |
| --- | --- | --- |
| 首次结束 | 2 / 1 / 2，批次「需处理」，提示「遇到第一个失败已暂停」 | id-2, id-5, id-6 |
| 切到代理页再回来，打开活动中心 | 2 / 1 / 2（结果保留） | — |
| 只重试失败项 | 3 / 0 / 2 | + id-6 |
| 继续剩余 | 5 / 0 / 0，移到「已结束」 | + id-7, id-8 |

各项实际派发次数：id-2、id-5、id-7、id-8 各 1 次，id-6 2 次。执行期间底栏显示「正在打开 1/5」，其他行的「打开」可用，搜索照常筛选；失败原因留在环境-6 行内，顶部没有错误条。另起一批 4 个，第 1 项在途时点「取消剩余」：完成 1、已取消 3，只发出 1 个启动请求。

### A11 同时出现多种反馈（通过）

`core=missing&update=1&recovery=1&agentDownAt=4000&agentDownMs=8000&fail=id-6`，期间点下载内核、从活动中心安装更新、打开环境-6：

| 时刻 | 基线：提示条数 / 提示区高 / 表格上沿 | R4：提示条数 / 高 / 上沿 | R4 放置 |
| --- | --- | --- | --- |
| 2.5 s | 4 / 298 / 394 | 3 / 158 / 254 | 安全提醒；内核缺失（阻断）；「活动中心另有 2 项」 |
| 触发后 | 5 / 360 / 456 | 3 / 158 / 254 | 活动中心：进行中「应用更新 4%」，需处理「内核」「服务器更新」；环境-6 行内错误 |
| 7 s（Agent 断连） | 5 / 338 / 434 | 3 / 150 / 246 | 全局那一条换成「Agent 未运行 · 重新检查」；底栏「Agent 未运行」 |
| 17 s（已恢复） | 5 / 360 / 456 | 1 / 70 / 166 | 只剩安全提醒；内核下载完成、底栏「内核就绪」；活动中心：需处理「更新失败原因」「服务器更新」，已结束「Agent 已恢复」 |
| 取消恢复尝试后 | 4 / 290 / 386 | 0 / 0 / 96 | 提示区收起 |

Agent 断连期间搜索、切页、打开活动中心都正常。安全提醒在全程可见，「取消恢复」可直接处理。

### 原生窗口

`tauri dev`（本机模式真实数据，只查看，未开关、未修改任何环境与代理）：1280×800 下标题行出现「活动」入口，底栏「数据更新于 hh:mm · Agent 正常 · 内核就绪」；活动面板在表格余宽不足 760 时以覆盖形态打开，空态文案正常（`native-1280.png`、`native-activity-empty.png`）。手动结束本次启动的 Agent 后，下一轮列表请求失败，底栏变为「刷新失败 · 数据为 04:48」，两行保持显示（带时间旧快照，`native-agent-down.png`）；壳探测独立运行并在几秒内把 Agent 重新拉起，下一轮刷新成功后底栏回到「数据更新于」（`native-agent-down2.png`）。这次壳在下一次报告前已完成重启，界面没有出现「Agent 未运行」，Agent 断连与恢复的提示路径由模拟层覆盖（A11）。期间出现两次 `xiumbrowser-agent`（本次启动的调试版）的钥匙串授权框，已允许。

## 证据文件

截图 `/tmp/xb-r4/shots/`：`a09-{before,after}-*`、`a10-{during,first,proxies-page,retried,resumed,cancel}.png`、`a11-{before,after}-{1..5}-*.png`、`native-*`。数据 `/tmp/xb-r4/{a09,a11}-{before,after}.json`、`idle-{before,after}.json`。脚本 `/tmp/xb-r4/{a09,a10,a11,idle}.mjs`（puppeteer-core 在仓库外）。

## 保守决定（文档未定、用户不在）

- 批次历史只存在本窗口内存（上限 30），不落盘：其中有环境名与失败原因，属于账号数据；切页、关闭面板后仍在，换账号即清空。应用重启后不保留。
- 批量打开 / 关闭不自动弹出活动面板，进度看底栏与「活动」徽标，失败留在行内；避免面板挤占表格。
- 「跳过」「已取消」与「完成 / 失败 / 待处理」并列计数，六项相加等于目标数；A10 的三项计数口径保持不变。
- 显示旧快照时只暂停接管（依赖新锁）；打开仍可尝试，服务器取锁时会最终裁决。
- 单个代理的行内检测不进活动中心，只有批量检测成批次。
- 养号、计划进度与同步输入仍在顶部（同步输入按规格持续醒目）；养号与计划移入活动中心留给后续。
- 短成功提示（3 秒、悬停暂停）未改：现有提示含导出路径等需要阅读的内容。

## 待验证与已知限制

- 真实团队服务器上的会话切换、401/403 失去权限与共享锁显示（本机无团队服务器，用模拟层与 SQL 验证）。
- 休眠唤醒的合并刷新在 headless 中无法真实睡眠，只有单元测试（定时器间隔检测）与前台 / 焦点事件路径。
- 新文案在长语言（德、俄）下活动面板与底栏的截断，以及 Windows WebView2 下的表现。
- `sign_in_shared_with_me_carries_the_lock` 需在有 Postgres 的环境运行一次。

## 合并注意

与并行分支可能冲突的文件：`App.tsx`（R4 在数据、操作、提示、检查器附近改动集中，`restrictionKey` 与项目导出 / 导入移出到 `launchNotice.ts` / `hooks/useProjectTransfer.ts`）、`hooks/useWorkspaceData.ts`（重写）、`hooks/useProfileOps.ts`（`setError` / `onLaunchFailed` 改为 `activity`）、`components/workspace/AppNotices.tsx`（内核、更新、服务器更新移到 `SystemActivity.tsx`）、`StatusFooter.tsx`、`TitleRow.tsx`、`ProfileTable.tsx`、`ProfileListStates.tsx`、`BulkBar.tsx`、`Proxies.tsx`、`profileActions.ts`、`Icon.tsx`、`styles/workspace.css`（末尾追加）、`i18n.ts` 与 15 个语言文件（末尾追加 35 个键）、`dev/tauriMock.ts`、`server/src/shares.rs`、`server/src/sign_in_tests.rs`、`desktop/src-tauri/src/commands.rs`（`shared_with_me`）。

## 回退

按提交逆序回退；数据与存储格式未改，无新增本地偏好键。服务端改动只增加可选字段，回退任一端都不影响另一端。
