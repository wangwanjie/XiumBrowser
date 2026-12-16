# R7 其余工作流｜交付记录

基线 `3f74330`（refactor/ui-workspace，含 R1–R4、R2、R8、订阅分组、原生菜单）· 2026-12-17 · 任务 R7 · 用例 A15–A19。上游：[27-ui-refactor.md](27-ui-refactor.md) R7 行、§3 A15–A19、§4；[27a-workspace-design.md](27a-workspace-design.md) §2「转移与共享」与「其余页面」表（首次使用、恢复、用户、扩展、书签、自动化、AI 助手、回收站、设置）。

## 改动边界

分四组提交，每组可单独回退。安全机制只做展示与引导：密钥交接、恢复流程、二次验证、服务端权限检查、更新签名校验均未改动。`App.tsx` 保持 1076 行（只在已有行上追加两个属性）。`api.ts` 只在末尾追加 `trashBySource`。新增文案 122 个键 × 18 种语言（i18n.ts 与 15 个 locales 末尾追加）。新增样式集中在 `styles/flows.css`（main.tsx 多一行引入）。模拟层场景写在新文件 `dev/tauriMockR7.ts`，`tauriMock.ts` 只改两行（引入与包一层）；不带 R7 参数时行为不变，只为新命令 `trash_by_source` 补默认实现。

| 提交 | 组 | 内容 |
| --- | --- | --- |
| `c6274f3` | 首次使用与团队（A15、A16） | `workspace/authFlow.ts`、`workspace/transfer.ts`、`components/AuthSteps.tsx`；Login / ServerSetup / Enrol / RecoveryFlow / Users / ShareDialog / BulkBar（只动移动下拉里的跨来源两段）/ Ask（详情保留换行） |
| `3d65395` | 扩展与书签（A17 前半） | `workspace/scope.ts`、`components/ScopedPicker.tsx`；ExtensionsView、BookmarksView |
| `4f32824` | 自动化与助手（A17 后半、A18） | `workspace/automationRuns.ts`、`workspace/updateFailure.ts`、`hooks/automationWatch.ts`；batches.ts（新种类 automation 与可选 meta）、useActivity（`track` / `sync`）、ActivityPanel、StatusFooter、SystemActivity、useUpdates、AutomationsView、AssistantsView、Settings（关于页）、App.tsx（两处同行属性） |
| `0332c04` | 设置与回收站（A19） | 壳 `trash_by_source`（commands.rs，原 `trash` 行为不变、映射抽成 `trash_rows`；main.rs 注册）、api.ts 末尾 `trashBySource`、`workspace/trash.ts`、Trash.tsx |

## 一、首次使用与团队（A15、A16）

### A15 登录前各流程（模拟层通过，原生只验首次本机）

`?mock&auth=setup|signin|awaiting|invite|recovery`，1280×800 简中深色，脚本 `/tmp/xb-r7/a15.mjs`。

| 步骤 | 结果 |
| --- | --- |
| 首次使用 | 并列两张卡：「在本机使用（无需账号，数据留在本机，以后可连团队）」与「连接团队服务器」；本机入口零账号步骤（`a15-1-setup.png`） |
| 已有服务器登录 | 顶部写出「服务器：https://team.example.test · 更换服务器」，下一步说明；底部写出该服务器只能受邀加入（`server_info`）（`a15-2-signin.png`） |
| 密码错 | 邮箱保留、密码清空并说明「密码被拒绝，已为安全清空；邮箱保留」 |
| 连不上服务器 | 邮箱与密码都保留，提示「已输入的内容仍保留，可直接重试」 |
| 二次验证 | 步骤条「✓ 密码 → 验证器代码」，下一步「输入 6 位代码，密码已通过」；验证码错时清空验证码；「取消」回到密码步（`a15-5/6`） |
| 更换服务器 | 在登录页内换成服务器设置，带「返回」（`a15-7`） |
| 等待密钥 | 验证码之下是步骤「✓ 账号已创建 → 密钥交接 → 解锁」，写明由谁操作（所有者或管理员在「团队 → 允许加入」）、每 10 秒自动核对与最近核对时间；退出登录、改为本机使用两条返回路径保留（`a15-8/9`） |
| 邀请 | 三步「邀请码 → 邮件验证码 → 设置密码」，从第二步起显示目标服务器；错误邀请码保留地址与代码（`a15-10/11/12`） |
| 找回密码 | 恢复密钥默认遮住（`-webkit-text-security: disc`，可临时显示）、关闭自动填充；等待期显示本地绝对时间 + 时区（`Dec 18, 2026, 04:18 AM GMT+8 (Asia/Shanghai)`）、剩余「约 23 小时 12 分」、已完成步骤、每 60 秒自动核对；取消按钮写成「取消找回并返回」（`a15-13/14`，英文浅色与阿拉伯文 `a15-recovery-wait-*`、`a15-setup-*`） |

失败分类与步骤计算在 `workspace/authFlow.ts`：401 清掉本步秘密，status 0 / 5xx 全部保留，403 与 IP 名单、旧组织密钥按策略说明且不清秘密。

### A16 成员与管理员、共享、跨来源转移（模拟层通过，真实团队服务器待验证）

`?mock&role=member|admin`、`&xfer=partial`、`&noManage=id-3`，脚本 `a16.mjs`、`a16share.mjs`。

- **权限一致**：成员只看到「团队 / 项目访问权限 / 角色」三个页签，没有「邀请」按钮（服务端 `create_invitation` 本来就拒绝），没有待放行计数与「如何添加成员」，改为说明「你的角色是成员，只有所有者和管理员可以邀请、放行、改角色或移除」；管理员六个页签、可邀请、待放行计数 1、「允许加入 / 移除」按钮（`a16-users-member.png`、`a16-users-admin.png`）。
- **跨来源转移确认**：确认框首行写明「从：本机 · 本地调试 → 到：团队 · 产品验收 · 共 4 个环境」；移回本机另说明「你给他人的访问权在团队原件位于回收站期间不可用，恢复原件后重新生效」（服务端 `shared_with_me` 过滤 `deleted_at`）（`a16-toteam-confirm.png`、`a16-tolocal-confirm.png`）。
- **部分成功**（第 2 项第二步失败、第 3 项第一步失败）：
  - 本机 → 团队：「已移到团队项目「产品验收」：1 个，本机原件在本机回收站。代理一并转入团队列表。两边都在：1 个（团队副本已建立，本机原件未能移入回收站：环境-6（原因））。未移动，仍只在本机：环境-8（原因）。停止后未尝试：1 个」（`a16-toteam-result.png`）。
  - 团队 → 本机：「已移到本机：1 个，团队原件在团队回收站。两边都在：1 个（服务器保留了团队原件：环境-7（原因））。未移动，仍只在团队：环境-9。停止后未尝试：1 个」（`a16-tolocal-result.png`）。
  - 计数恒等：已移动 + 两边都在 + 未移动 + 未尝试 = 目标数（`tests/flows.test.ts`）。
- **授权对话框**：无「管理访问」的团队环境列为排除项并跳过；结果分行说明「已先复制到团队：1 个，本机原件保留」「已授权 1 / 2」「在某项处中止」「停止后未尝试 n 个」；已复制的副本记在对话框内，重试时不再上传（再次授权前后 `upload_profile` 调用数 1 → 1）（`a16-share-before/after.png`）。

## 二、扩展与书签（A17 前半，模拟层通过，原生页面已打开）

`?mock&ext=1&noEdit=id-3,id-7`，脚本 `a17ext.mjs`、`extperf.mjs`。

- **范围与排除项**：页面顶部写「范围：全部环境 · 12 个，分属 2 个项目」，切到项目后为「范围：项目「本地调试」· 6 个环境」。目标选择器首行「作用于 9 个：本机 6 个、团队 3 个 · 其中 1 个正在打开，关闭前会跳过」，下列「不作为目标：复制来源「商店验收-1」」「不包括——无编辑权限（2 个）：演示站点-3；环境-7」；按项目分组、可筛选、分组三态勾选（`a17-ext-copy-picker.png`、`a17-ext-project-local.png`）。
- **全部移除**：原来无确认、对无编辑权的环境也发请求。现在先确认「将从 10 个环境移除：本机 6 个、团队 4 个；不会改动——无编辑权限（2 个）」，只对可编辑的逐项执行，结果「已从 9/10 个环境移除「示例钱包」。环境-5：原因」（`a17-ext-remove-confirm.png`）。
- **2000 个目标**（R3 遗留）：同一 headless 脚本、开发模式 12 次：选择器打开 p95 175.3 → 47.3 ms，DOM 节点 8072 → 1092（展开分组每页 100 行）；扩展行的环境标签先显示 12 个（`a17-ext-2000-picker.png`）。切到扩展页 p95 89 → 105 ms（开发模式噪声范围内，页面打开路径本次未改）。
- **书签撤销编辑**：记录打开时的原样，改名后底部出现「有未保存的修改 · 撤销修改」，撤销恢复为原名；有修改时点「取消」先确认「放弃对「…」的修改？尚未有任何内容下发到环境」。「全部环境」说明为动态范围（以后新建的也包括，下次打开生效）；指定范围显示「之前选的 2 个不在当前列表（其他项目或已删除），保持不变」，保存时这些 ID 原样保留（`a17-bm-edit/dirty/discard.png`）。

## 三、自动化与助手（A17 后半、A18）

### A17 自动化（模拟层通过）

`?mock&auto=1&runMs=6000`，脚本 `a17auto.mjs`。勾 3 行 → 更多操作 →「自动化 (3)」：页头「已预选环境：3（商店验收-1, 回归检查-2, 环境-6）」，运行对话框「已选 3 / 12」。运行后：

- 活动中心出现批次「自动化「站点巡检」· 3 个环境」，进行中 3；切到环境页后任务失败，批次在后台推进为失败 3 并带脱敏原因（模块级轮询，离开自动化页也更新）；「查看运行记录」回到自动化页并打开该任务日志（`a17-auto-activity-running/failed.png`、`a17-auto-back-to-run.png`）。
- 日志、失败原因与「复制日志」的剪贴板内容中，代理认证段、`session=` / `token=` 参数均为 `•••`；全程 DOM 中检索标记串 0 处（修复前日志卡片预览里出现 2 处）。
- 任务卡与日志窗写环境名，不在当前列表的保留 ID。

### A18 助手、主题、更新（模拟层通过；助手原生通过）

- **助手**（`?mock&assist=1`、原生）：每个客户端写明「只修改本机当前用户的 X 配置，其他电脑与其他用户不受影响」；连接 / 断开后在该客户端下写「需重启 X 才能开始使用 / 断开才会生效」；团队访问写明「保存在本机 XiumBrowser 的设置中，立即生效、无需重启；关闭后新的请求立即被拒绝」（依据 broker.rs 每次请求读取开关）；复制命令与片段前标明「只含本机程序路径（可能包含用户名），不含密钥或口令」。原生（隔离 HOME）连接后 `/tmp/xb-r7-home/Library/Application Support/Claude/claude_desktop_config.json` 写入条目、断开后为 `{"mcpServers": {}}`（`native-8/9`）。
- **切换主题**：设置里浅色 → 跟随系统 → 深色，前后 localStorage 其他 4 个偏好键（语言、密度、导航等）均未变化；原生切换浅色正常（`native-11-light.png`）。
- **更新下载失败**（`?mock&updfail=download`）：失败后活动中心卡片写「下载中断。未安装任何内容，当前版本保持不变，可以直接重试」+ 原因，按钮变为「重试」并保留「下载安装包」；设置「关于」显示同一份状态（同一原因、同一重试），重试后进入下载进度（`a18-update-download-failed.png`、`a18-update-about-failed.png`）。`updfail=signature` 时说明「签名校验未通过，已拒绝安装，当前版本保持不变，请从发布页下载并核对来源」，不再提供重试（`a18-update-signature-failed.png`）。签名校验仍只在 `src-tauri/update.rs`，界面只按失败前阶段与错误文字分类。

## 四、设置与回收站（A19）

壳新增 `trash_by_source`：本机（Agent）与团队（服务器）分别读取、各自带回错误，本机模式不查团队。`cargo build` 通过，`cargo test -p xiumbrowser-desktop` 62 通过、1 失败（已知 `automations::tests::the_shipped_packages_run_on_this_build`）。

模拟层（`?mock&trash=1`，运行时 `__mockR7Trash.fail`，脚本 `a19.mjs`）：

| 步骤 | 结果 |
| --- | --- |
| 两侧各两项 | 列表写出来源与原项目，可按全部 / 本机 / 团队筛选；危险区「清空回收站」「清空本机回收站（2）」「清空团队回收站（2）」均可用（`a19-1-both.png`） |
| 恢复本机一项 | 「已将「旧环境-A」恢复到 本机 · 本地调试」 |
| 恢复团队一项（原项目已删） | 「「团队旧环境-D」未能恢复：原因」，页面解除忙碌（原来恢复失败没有捕获，页面会一直禁用） |
| 团队一侧读取失败 | 只显示本机的项，上方「团队回收站没有读到：Request failed (503)。下面只显示本机的项，「清空全部」已暂停」并可重新读取；「清空回收站」与「清空团队回收站」禁用，「清空本机回收站（1）」可用（`a19-3-team-failed.png`） |
| 本机一侧读取失败 | 对称：只显示团队的项，「清空本机」禁用（`a19-6-local-failed.png`） |
| 恢复读取后清空全部 | 确认框写明数量，并说明团队项需要删除权限、服务器可能先要求验证码；无删除权限的一项（服务端 403）留下：「1 个无法删除，仍保留在此：无权限：需要“删除环境”权限」（`a19-4/5`） |

原生（隔离数据目录，本机模式）：新建一个测试环境 → 删除 → 回收站显示「testR7—A · 本机 · 无项目 · 现在」，本机模式下不显示来源筛选与单侧清空 → 恢复后提示「已将「testR7—A」恢复到 本机 · 无项目」，回收站为空（`native-16-trash-one.png`、`native-17-restored.png`）。

## 原生检查

`tauri dev`（`devUrl` 指向 5299），`HOME=/tmp/xb-r7-home`、`XIUMBROWSER_HOME=/tmp/xb-r7-home/data`，Agent 数据、壳设置、客户端配置都落在临时目录；未接触用户真实数据目录、真实环境、代理、扩展、设置或回收站。首次启动直接进入本机模式（零账号步骤），扩展、自动化、AI 助手、设置（常规 / 关于）、回收站页均正常绘制（`/tmp/xb-r7/shots/native-*.png`）。期间未出现钥匙串授权框。结束后已退出本次启动的 `tauri dev`、桌面壳与 `xiumbrowser-agent serve`，并释放 `/tmp/xb-app.lock`。

## 测试

`npm test` 112 项全部通过（新增 `tests/flows.test.ts`、`scope.test.ts`、`runs.test.ts`、`trash.test.ts` 共 18 项）；`npx tsc --noEmit -p .` 通过。

## 证据文件

截图 `/tmp/xb-r7/shots/`：`a15-*`、`a16-*`、`a17-*`、`a18-*`、`a19-*`、`spot-*`（英文浅色 / 阿拉伯文深色 / 简中浅色的回收站、扩展、助手）、`native-*`。脚本 `/tmp/xb-r7/{a15,a15lang,a16,a16share,a17ext,a17auto,extperf,a18,a19,spot}.mjs`，辅助 `h.mjs`（puppeteer-core 在仓库外）。

## 保守决定（文档未定、用户不在）

- 被服务器拒绝的秘密（密码、验证码、恢复密钥、注册时的两次密码）清空；网络类失败全部保留在内存，便于重试。不写入任何持久存储。
- 跨来源转移在第一步失败时停止，其余记为未尝试（与原逻辑一致）；第二步失败不再算作失败，而是「两边都在」并给出原因。
- 「全部移除」扩展只对本机与有编辑权的团队环境执行，单项失败不中断。
- 自动化批次只在本窗口内存中（沿用 R4），各项一起跟随任务状态（Agent 不提供逐环境结果），不能逐项重试；Agent 重启后找不到任务时记为失败并说明「结果未知」。
- 签名未通过的更新不提供「重试」，只留手动下载核对。
- 回收站只要有一侧未知就暂停「清空全部」；旧版壳没有 `trash_by_source` 时回退到 `trash` 并视为未知。
- 书签只在点「取消」时保护未保存修改；切到其他页面会丢弃编辑中的内容（与原行为相同）。

## 待验证与已知限制

- A15 的服务器登录、邀请、等待密钥、二次验证、恢复等待，A16 的成员 / 管理员与转移、共享，均需在真实团队服务器上原生验证（本机无团队服务器，只用模拟层）。
- 原生更新下载失败与签名失败路径未实测（当前构建无可用更新）。
- 设置页「设置搜索、即时偏好标注生效时机、本地 API 端口被外部配置覆盖时的说明」未做，留给后续。
- Extensions.tsx（单环境扩展对话框）与 ExtensionPackage.tsx 未改。
- 新文案在德、俄等长语言下的截断、Windows WebView2 未检查。

## 合并注意（共享文件）

与 R5 / R6 / R9 可能冲突：`components/workspace/BulkBar.tsx`（只改 `moveSelect` 内的 `sendToTeam` / `takeHere` 与一行 import；R6 的代理分配段未动）、`api.ts`（末尾追加 `trashBySource` 与 `TrashBySource`，R9 也在末尾追加，按顺序合并即可）、`i18n.ts` 与 15 个语言文件（末尾追加 122 个键）、`dev/tauriMock.ts`（两行）、`App.tsx`（第 489 行 ActivityPanel 加 `onOpenRun`、第 877 行 AutomationsView 加 `activity`、Settings 的 `shell` 行加 `updates`）、`main.tsx`（引入 `styles/flows.css`）、`desktop/src-tauri/src/commands.rs`（`trash` 区域）与 `main.rs`（注册命令）、`hooks/useActivity.ts`、`workspace/batches.ts`、`components/workspace/{ActivityPanel,StatusFooter,SystemActivity}.tsx`、`hooks/useUpdates.ts`、`components/Ask.tsx`（详情 `white-space: pre-line`）。

## 回退

按提交逆序回退；每组独立。存储格式未改，未新增本地偏好键；壳新命令只是新增，回退前端后旧命令照常可用。
