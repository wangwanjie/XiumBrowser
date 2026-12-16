# R6 代理资产页｜交付记录

基线 `3f74330`（refactor/ui-workspace，含 R1–R4、R2、R8、订阅分组、原生菜单）· 2026-12-17 · 任务 R6 · 用例 N05–N07，外加用户补充「选中节点移入分组」。上游：[27-ui-refactor.md](27-ui-refactor.md) R6 行与 §1.2 证据表「代理页统计传入环境」一行；[27b-proxy-routes.md](27b-proxy-routes.md) §2、§4 N05–N07；[27a-workspace-design.md](27a-workspace-design.md) §1「检查器」、§2.3。

## 改动边界

| 提交 | 内容 |
| --- | --- |
| `c49e0fc` Agent | `store.rs`：`proxies.disabled_at` 列；`proxy_bindings`（每条「环境 → 代理」绑定及两端状态）、`proxy_binding_of`、`proxy_marks`（检测时间、停用时间）、`set_proxy_disabled`、`unreadable_proxy_ids`、`delete_proxy_checked`（计数与软删除同一事务，`expect_refs` 不符则不删）；`upsert_profile` 拒绝新绑定到已停用代理（已有绑定照常保存，`err.proxyDisabled`）。`ipc.rs`：`proxies.list` 补 `last_checked_at`、`disabled`；新增 `proxies.references`（按代理 ID 聚合本机全部环境，回收站、运行中单独计数）、`proxies.setDisabled`；`proxies.delete` 接受 `expect_refs`（`err.proxyRefsChanged`）；`profiles.list` 标出 `proxy_problem`（missing / disabled）；`profiles.restore` 返回 `proxy_problem`；启动前 `refuse_broken_binding`：绑定的代理已删除或停用即拒绝，即使允许无代理打开（`err.proxyMissing` / `err.proxyDisabled`）。新增 4 项测试 |
| `f89e8ca` 服务端 | `DELETE /v1/proxies/{id}?expect_refs=N`：与此刻有效引用数不同返回 409 `proxy_refs_changed`，条件写进同一条删除语句；不带参数行为不变。新增 1 项测试 |
| `fd58c9d` 桌面壳 | `proxy_references`、`set_proxy_disabled` 命令；`delete_proxy` 带 `expect_refs`；409 映射 `err.proxyRefsChanged`；团队代理列表补 `last_checked_at`，注明 `shared_with_profiles` 为全组织口径；`UiProfile.proxy_problem` |
| `265349f` 纯逻辑 | `proxyAssets.ts`、`workspace/batches.ts`（失败分组）、`api.ts`（末尾追加 `proxyAssetsApi`；`LocalProxy` 补三字段、`Profile` 补 `proxy_problem`）、`tests/proxyAssets.test.ts`（14 项） |
| `e35b648` 文案 | 103 个键 × 18 种语言，插在 `pg.appliedSome` 之后 |
| `e4329ea` 页面 | 见下「界面」 |
| `5fb86d5` 模拟层 | `&r6`、`&member`、`&unreadable=`、`&px20`、`&checkMs=` 与运行时 `__mockCtl.bind`、`checkPeak` |
| `f3e948d`、`da1508e` | 代理表样式；对话框层叠在覆盖式检查器之上 |

`App.tsx`：1076 → 1068 行（代理页入参收拢为 `local / shell / me / proxy / onProxySaved`，环境检查器加「在代理页查看」）。

### 界面

- **Proxies 拆分**：`hooks/useProxyAssets.ts`（来源、列表、引用、可见环境、钥匙串、按会话与来源分代次）、`components/proxies/ProxyToolbar.tsx`、`ProxyRow.tsx`、`ProxyCells.tsx`、`ProxyInspector.tsx`、`MoveToGroup.tsx`、`components/workspace/ProxyAssign.tsx`、`styles/proxies.css`（随代理页懒加载）。
- **来源**：本机模式只显示「来源 本机」；团队模式显示「本机 / 团队」切换和口径说明（统计本机全部环境 / 统计整个组织的环境（服务器））。环境检查器「在代理页查看」继承环境来源并直接打开该节点检查器。新建、粘贴、订阅导入、更新订阅、表单保存都写到当前来源（此前粘贴与订阅导入按壳模式写）。
- **列表**：「最近检测」两字段——徽标（成功、失败、检测中、尚未检测、结果已过期、凭据不可读）＋「上次：国家 · IP · 时间」（缺时间写「时间未知」），有本次运行时第三行「本次：…」。「使用情况」：N 个环境（· 可查看 M 个 · 运行中 · 回收站）/ 未使用 / 引用待确认 / N 个环境，均无权查看明细。筛选「检测状态」「引用」。按钮「检测当前结果（n）」（筛选或搜索收窄时出现）、「检测所选（n）」、「全部检测（n）」。
- **检查器**（R3 `InspectorFrame`，≥760 并排 352，否则覆盖）：类型、地址、来源与分组、可否修改（不可时写原因）、停用状态；最近检测；引用环境（明细、无权查看的数量、口径）；线路占位（R9）；最近相同出口（独立指标）；变更影响；本次会话检测记录（只读）；诊断说明（谁检测、检测服务能看到什么，点按钮前不发请求）＋「重新诊断」（复用 `NetworkReport` 拆出的 `DiagnosisSteps`，经 `redactDiagnosis` 脱敏；检测服务无回应时结论为「验证未完成」）；停用 / 恢复启用、删除。
- **分组**：选中 → 「移入分组…」对话框（已有分组 / 新建分组 / 移出分组，预览「将移动 n；已在该分组 m；无权修改 k」，无权的列名跳过）；「移出分组」快捷按钮；「新建分组」创建空分组（只存本机界面 localStorage，按来源分开，有节点后自动转为普通分组），可改名、删除。只改 `group_id / group_name`，节点 ID 不变。

## 验收（vite dev + `?mock`，1280×800，简中深色；脚本与截图在仓库外 `/tmp/xb-r6/`）

### N05 引用口径与可分配集合（通过）

修复前（基线代码）：`Proxies.usedBy` 与 `deleteImpact` 按 App 传入的当前项目 `profiles` 计数，批量分配的「各用各的」也只看当前列表——在项目 A 里，被项目 B 使用的节点算作空闲并进入候选（docs/27 §1.2 已核实的代码路径）。

修复后（`?mock&r6`，在项目「本地调试」里）：

| 场景 | 结果 |
| --- | --- |
| 本机 HK-01（A 1 个、B 2 个、回收站 1 个） | 「3 个环境 · 回收站 1」，检查器列出环境-6 · 本地调试、回归-B1/B2 · 本地回归，口径「统计本机全部环境」 |
| 团队（owner）全组织计数 | 团队 HK 出口「3 个环境 · 可查看 1 个」；其他项目在用「2 个环境，均无权查看明细」；旧服务端节点「引用待确认」；团队空闲节点「未使用」 |
| 受限成员（`&member`） | 同上计数，检查器「另有 2 个在你无权查看的项目中」；他人添加的 2 个节点标「只读」 |
| 「各用各的（8 个未使用）」候选 | 只含确认为零、未停用、凭据可读的节点；已停用 US-01 灰显，已被用的 HK-01、办公室出口带引用数 |
| 提交前有人把 HK-02 绑给环境-12（`__mockCtl.bind`） | 「已设置 2 个。未设置：回归检查-2 → HK-02（期间已被占用）」，冲突项不写入 |

截图：`n05-local.png`、`n05-team-owner.png`、`n05-member-inspector.png`、`n05-assign-menu.png`、`n05-assign-conflict.png`。

### N06 20 个节点批测（通过）

`?mock&r6&px20&unreadable=b05&checkMs=900`，勾选「批测分组」20 个 →「检测所选（20）」：

| 步骤 | 结果 |
| --- | --- |
| 检测中再点 | 按钮禁用 |
| 切到环境页，开活动中心 | 批次 A：完成 6 · 失败 4 · 待处理 10，分组「超时 2 · 检测服务不可用 1 · 凭据不可读 1」 |
| 回代理页再点「检测所选」 | 提示「4 个已在排队或检测中，未重复加入」，新批次 B 16 项（已结束的项可以再测） |
| 两批同时在跑 | 检测并发峰值 3（全局闸，合计不超过 3；修复前两批各 3、峰值 6） |
| 取消 B 剩余 | B：完成 2 · 失败 1 · 已取消 13，合计 16 |
| A 终态 | 完成 15 · 失败 5，合计 20 |
| 改动批测-03 端口后「只重试失败项」 | 批测-03「已跳过 · 排队后配置已变更，请重新检测」；批测-05 凭据不可读不发请求直接记失败；其余 3 项重新派发（检测请求 +3），成功项未再派发 |

截图：`n06-running.png`、`n06-activity-after-leave.png`、`n06-dedupe.png`、`n06-settled.png`、`n06-retried.png`、`n06-list.png`。

### N07 删除、停用、凭据不可读、无变更权、回收站恢复（通过）

| 场景 | 结果 |
| --- | --- |
| 删除 HK-01 | 确认框「本机：将删除 1 个节点。其中 1 个正被 3 个环境使用（环境-6、回归-B1、回归-B2）…回收站中有 1 个环境使用它们…如果只是暂时不用，可以改为“停用”」 |
| 预览后、确认前有人改绑环境-8 | 「已删除 0 个。未删除：HK-01（确认后引用数已变化，未删除任何节点…）」，节点仍在；agent / 服务端同样拒绝（Rust 测试） |
| 重新预览（4 个）后删除 | 「已删除 1 个」；环境页 4 行变为「绑定的代理已删除，请重新选择代理。· 需要处理 · 去修复」 |
| 停用办公室出口（运行中的环境-4 在用） | 确认框说明不再接受新绑定、1 个环境恢复前不能打开、运行中的 1 个保持到关闭；之后状态「已停用：不接受新绑定，也不能启动」，可恢复启用 |
| 凭据不可读（`&unreadable=x4`） | 徽标「凭据不可读」，钥匙串提示条与重试保留 |
| 回收站恢复「缺节点-T2」 | 回到环境列表即「绑定的代理已删除… · 去修复」；agent 测试：恢复返回 `proxy_problem: missing`，启动返回 `err.proxyMissing`（允许无代理打开也拒绝） |
| 无变更权（受限成员） | 他人添加的节点删除按钮禁用并写明原因，检查器「可否修改」同一原因、无删除入口；与自己的节点一起删时预览「1 个无权删除的节点保持不变」 |

截图：`n07-delete-preview.png`、`n07-delete-refused.png`、`n07-disabled.png`、`n07-profiles-after.png`、`n07-restored.png`、`n07-member-readonly.png`、`n07-member-delete-preview.png`。

### 移入分组（用户补充，通过）

`?mock&r6` 本机：未分组的办公室出口、住宅 IP 德国 → 新分组「虚构-整理组」；KR-01 → 已有「机场 B」；住宅 IP 德国 → 移出分组；新建空分组「虚构-空分组」显示提示行。全部环境的 `proxy.id` 前后逐一相同。受限成员团队来源：选自己的团队 US 出口与他人添加的节点 → 预览「将移动 1；无权修改 1」，结果「已移动 1 个；跳过无权修改的 1 个：其他项目在用」。截图：`grp-dialog-新建分组.png`、`grp-after.png`、`grp-team-member.png`。

### 其他

- 检查器打开时诊断与检测请求 0 次，点「重新诊断」后 1 次；模拟层故意在步骤里回显带凭据的请求 URL，检查器显示为 `socks5://•••@…`，全文不含口令（`diag-inspector.png`）。
- 宽度：900×560 表格 814/814 无横滚，检查器覆盖；1440×900 并排（`narrow-900*.png`、`view-1440x900-zh-inspector.png`、英文 `view-1280x800-en.png`）。

### 原生应用（tauri dev，本机模式，真实数据只看不改）

- 首次启动的两次钥匙串询问来自本次启动的 `xiumbrowser-agent`，已允许。
- 代理页：「来源 本机 · 统计本机全部环境」，用户的 15 个节点全部显示上次结果（成功 · US · IP · 02:09），VanJay-tuic「1 个环境」，其余「未使用」——引用来自新 agent 聚合（`native-proxies.png`）。
- 用「粘贴列表」新建两个虚构节点 `XB-R6-TEMP 192.0.2.201/202:1080`，搜索后出现「检测当前结果（2）」；勾选两项 →「移入分组…」→ 新建「XB-R6-GROUP」→「已移动 2 个节点」，两节点归入新分组（`native-move-dialog2.png`、`native-moved.png`）；删除分组的预览「本机：将删除 2 个节点。如果只是暂时不用，可以改为“停用”」→「已删除 2 个」，列表回到 15 个（`native-delete-preview.png`、`native-deleted.png`）。
- 清理：应用内软删除后，退出应用与 agent，再从本机库硬删这两行（`name LIKE 'XB-R6-TEMP%' AND deleted_at IS NOT NULL`），确认 0 行残留、未删节点仍为 15；没有环境引用过它们。真实节点与 Claude-2、Claude-New 未检测、未改动。agent 迁移给本机库 `proxies` 表加了可空列 `disabled_at`（只增不改）。
- 原生截图在 `/tmp/xb-r6/shots/native-*.png`。

## 测试

- `npm test`：110 项通过（新增 `tests/proxyAssets.test.ts` 14 项）；`npx tsc --noEmit -p .` 通过。
- `cargo test -p xiumbrowser-agent`：366 通过，1 失败为已知 `relay::tests::a_listed_private_address_is_dialled_from_this_machine`；新增 `store::tests::references_cover_every_project_and_count_the_trash_apart`、`a_delete_with_a_stale_preview_is_refused`、`a_disabled_proxy_takes_no_new_profiles_and_a_deleted_one_reads_as_missing`、`ipc::exit_check_tests::a_profile_whose_proxy_went_away_stays_blocked_after_restore`。
- `cargo test -p xiumbrowser-server`：71 通过（新增 `a_delete_with_a_stale_reference_preview_is_refused`；依赖 Postgres 的测试未设 `DATABASE_URL` 按约定跳过，删除语句里的引用数条件未在真实 Postgres 上跑过）。
- `cargo test -p xiumbrowser-desktop`：62 通过，1 失败为已知 `automations::tests::the_shipped_packages_run_on_this_build`。

## 保守决定

1. **时间未知的上次结果归入「结果已过期」**，文字写「时间未知」：无法判断新鲜度的结果不当作成功。过期阈值 24 小时（`STALE_AFTER_MS`）。
2. **团队引用口径为全组织**：`profiles` 行级策略按组织隔离，服务端计数不受项目权限限制；界面写「统计整个组织的环境（服务器）」，明细只列可见环境，看不到任何一个时为「无权查看明细」。服务端未改为按权限隐藏数量。
3. **三种结果的判定**：缺失＝拿不到数（旧 agent、旧服务端、调用失败）；无权查看＝数量已知但明细全不可见，或整页 401/403；确认为零。可分配集合只收「确认为零」；数量已知但明细不可见的节点视为已占用。
4. **停用只做本机**：服务端没有停用列，团队节点不显示停用入口（待办）。停用语义：拒绝新绑定（所有写入路径经 `upsert_profile`）与启动；已有绑定保存不受影响；运行中会话不中断。
5. **删除不硬拒**：有引用的节点仍可删除（行为与以前一致，环境进入「网络待修复」），后端只拒绝「预览后引用数变化」的删除。没有引用数的旧调用方（脚本、更新订阅里删除消失节点）行为不变。
6. **绑定代理已删除 / 停用时，允许无代理打开的环境也不能启动**：环境明明选过代理，悄悄直连违背用户意图。
7. **批量检测全局并发 3**：多个批次合计不超过 3；重新点击时只去掉同版本在途项，已结束的项允许再测。凭据不可读的项不发请求直接记失败（钥匙串放行后可「只重试失败项」）。版本变化的项跳过并说明，需要重新发起。
8. **检测历史只在会话内**（最多 10 条 / 节点，换账号清空），不落盘；诊断报告不保存。
9. **空分组只存本机界面**，不写入 agent 或服务端（分组本来就只存在节点上）。
10. **批量分配按所选环境自己的来源**取节点（团队模式下的本机环境也能批量换本机代理），不再依赖 App 的 `proxyList`。

## 待办与待验证

- 团队节点停用（需要服务端迁移、编辑 / 启动接口复核）。
- `expect_refs` 删除条件在真实 Postgres 上的集成测试（本机 colima 端口转发不可用，未跑）。
- 线路引用（R9 落地后接入检查器「线路」段与删除前「先替换或解除」）。
- 回收站页（R7 范围）可展示恢复接口返回的 `proxy_problem`；本轮只保证恢复后的行在环境列表与启动时阻断。
- 原生只在本机模式验证；团队模式的「本机 / 团队」切换与全组织计数只在模拟层验证。
- 「最近相同出口」依赖各节点上次检测的出口 IP，团队节点服务端不返回 IP 时显示「出口尚未检测」。

## 合并注意（共享文件）

- `desktop/src/App.tsx`：import 增加 `needsProxyFix`、`openProxyPage`；「去修复」的 `reason === "row.noProxy"` 改为 `needsProxyFix(...)`；`<Proxies>` 入参整体替换为一行；环境 `<Inspector>` 增加 `onShowProxy`。
- `desktop/src/api.ts`：`Profile` 增 `proxy_problem`；`LocalProxy` 增三字段；文件末尾追加 `LocalProxyReferences`、`proxyAssetsApi`（R9 也在末尾追加，合并时两段并存即可）。
- `desktop/src/i18n.ts`、`locales/*.ts`：新键集中在 `pg.appliedSome` 之后一段。
- `desktop/src/components/workspace/BulkBar.tsx`：代理分配换成 `ProxyAssign`，`proxyList` 入参保留未用。
- `desktop/src/components/workspace/Inspector.tsx`：外框拆成导出的 `InspectorFrame`；`NetworkReport.tsx` 拆出 `DiagnosisSteps`。
- `desktop/src/components/workspace/ActivityPanel.tsx`、`workspace/batches.ts`：批次项可带 `group`。
- `desktop/src/hooks/useProxyActions.ts`：`checkMany` 第二参数改为选项对象；新增 `history`、`recordDiagnosis`。
- `desktop/src/profileActions.ts`、`components/ProfileTable.tsx`：`proxy_problem` 的两个原因。
- `desktop/src/components/ProxyForm.tsx`、`ProxyPaste.tsx`、`MihomoImport.tsx`、`ProxyGroups.tsx`：保存带来源；`SubscriptionUpdate` 入参 `profiles` 换成 `origin` 与 `impactOf`。
- `agent/src/store.rs`：只有代理引用 / 停用相关函数、`disabled_at` 迁移与 `upsert_profile` 开头的停用复核；`agent/src/ipc.rs`：`proxies.*` 分支、`profiles.list` / `profiles.restore` 两处、`launch` 开头一处、三个新方法与 `binding_problem`。
- `desktop/src-tauri/src/commands.rs`：`delete_proxy` 签名变化、两个新命令（`main.rs` 已登记）、`UiProfile.proxy_problem`（所有构造处已补）、409 映射；`agent.rs` 的 `LocalProfile.proxy_problem`。
- `server/src/api.rs`：`delete_proxy` 增 `Query<DeleteProxyQuery>`。
