# R5 创建和编辑｜交付记录

基线 `3f74330`（refactor/ui-workspace，含 R1–R4、R2、R8、订阅分组、原生菜单）· 2026-12-17 · 任务 R5 · 用例 A12–A14。上游：[27-ui-refactor.md](27-ui-refactor.md) R5 行、§1.2 第 6 条（编辑器先存代理再存环境）、§2「R3–R5」、§3 A12–A14；[27a-workspace-design.md](27a-workspace-design.md) §1 编辑器空间预算与线框、§3「快速新建」「完整编辑」「保存契约」「离开保护」「批量创建与导入」；[27b-proxy-routes.md](27b-proxy-routes.md) §1.4（草稿代次失效，R2 已完成，本轮保留）。

## 改动边界

桌面前端为主；桌面壳 `create_profiles` 增加一个可选参数（见下）。Agent、服务端、存储格式未改。`App.tsx` 1076 → 1070 行。

| 文件 | 内容 |
| --- | --- |
| `editor/form.ts`（新） | 草稿 `EditorForm` 与初值 `formFromProfile`；`profilePayload`：编辑时以原记录为底、去掉只读展示字段（`proxy`、`lock`、`permissions`、`running`、`origin`、`project_name`、`shared_with`、`bundle_bytes`）后逐字段覆盖，项目、种子、最近打开时间、空值语义与表单不认识的字段原样带回；`allow_no_proxy` 只在没有代理时保留；`changesOf` 逐字段比较得到各分区改动；`blockersOf` 阻断项（结果未知、缺项目、半成品代理、团队缺代理、缺机型、设备矛盾、坐标格式），每项带分区与字段 id；`editorLayout` 按编辑器实宽分 wide / medium / narrow；`initialMode` 新建默认快速、编辑与指定分区默认完整 |
| `editor/saveFlow.ts`（新） | 保存边界：`runSave` 先存内联代理、存好即在会话里记下 ID、来源与草稿指纹，再存环境；重试时 `proxyPlan` 同来源同指纹复用、指纹变了按 ID 更新、来源换了才新建；`failureKind` 区分明确失败与结果未知（408/502/504、Agent 没有回答、超时、连接中断）；只有「新建」的结果未知需要核对，`reconcile` 用提交前快照与名称（代理再加主机、端口）找新记录，没有快照时只接受唯一匹配；`createLatch` 同步闩；`AppliedItem` 已生效项 |
| `editor/device.ts`（新） | 从 ProfileDialog 原样移出的机型、语言、时区辅助函数；`defaultPersona` |
| `workspace/imports.ts`（新） | `analyzeCsv`：逐行分为有效、错误（源行、字段、原因：时区、启动网址、机型）、重复（同文件同名、同账号、与目标位置已有环境同名）；`rowsToImport` 默认只取有效行；`templateName` / `cloneName` 与桌面壳 `naming`、agent `createMany` / `clone` 相同的命名；`bulkOutcomes` 批量返回映射到逐项；`verdictsByName` 按名称核对 |
| `workspace/batches.ts` | 新增批次种类 `create` / `import`；新增项状态 `unknown`（结果未知，不算失败，「只重试失败项」不含它）；`target` / `source` 元信息；`markSkipped` 预先跳过并写原因；`applyReconcile` 核对结论；完成项可带说明 |
| `hooks/useActivity.ts` | `start` 增加附加选项（元信息、预先跳过、核对方式、每轮结束回调、建好即回调批次 id）；新增 `reconcile`、`canReconcile` |
| `components/workspace/ActivityPanel.tsx`、`StatusFooter.tsx` | 批量创建 / 导入的标题与底栏进度；卡片显示「来源 → 目标位置」、未知数与「核对结果」；定位只给打开 / 关闭批次 |
| `components/ProfileDialog.tsx` | 1455 → 328 行，只剩外框：快速 / 完整两种呈现、分区切换与定位、常驻保存栏、查看变更、离开保护 |
| `components/editor/*.tsx`（新） | `GeneralSection`（位置、名称与默认名预览、阶段、标签、启动页、域名列表、备注）、`NetworkSection`（已保存 / 现配、检测、时区二选一、已存代理的复用说明）、`DeviceSection`（机型目录、指纹种子、快速模式的设备摘要）、`MachineSection` + `AdvancedSection`、`FingerprintOverview`（原右栏「将呈现的信息」）、`EditorChrome`（分区导航、变更摘要、已生效项、离开提示）、`BatchResult`（导入与批量创建结果） |
| `hooks/useProfileForm.ts`、`useProfileSave.ts`（新） | 草稿状态与载入、预览、R2 的草稿检测代次；保存会话、核对、已生效项 |
| `components/Logins.tsx`、`ProfileExtensions.tsx` | 各加一个可选回调 `onApplied`（账号保存 / 删除、扩展安装 / 移除），其余不变 |
| `components/CsvImport.tsx`、`AntidetectImport.tsx`、`BulkProfiles.tsx` | 预览、执行、结果改走活动中心批次（见 A14）；对话框加 `activity` 属性 |
| `api.ts` | 文件末尾追加 `createProfileExact` |
| `src-tauri/src/commands.rs` | `create_profiles` 增加可选 `name_exact`：只建一个时名称原样，本机转给 agent 已有的 `name_exact`，团队不再追加序号；不传时行为不变 |
| `styles/editor.css`（新）、`main.tsx` | 编辑器与导入样式；`main.tsx` 多一行 import |
| `i18n.ts`、`locales/*.ts` | 93 个新键 × 18 种语言 |
| `dev/tauriMock.ts` | R5 场景（见文件头） |
| `tests/editor.test.ts`、`imports.test.ts`（新） | 21 项新测试（A12 5 项、A13 10 项、A14 6 项）；全部 117 项通过 |

## 编辑器版式（docs/27a §1）

同一模拟层、简中，深浅两套配色各截一次（`layout-*.png`）。

| 视口 | 快速模式 | 完整模式 | 导航 / 表单 / 摘要 | 保存按钮 |
| --- | --- | --- | --- | --- |
| 1280×800 | 720×648 | 1040×752（min(1040,96vw)×min(760,94vh)） | 152 / 弹性 / 248，wide | 常驻，x 1057 y 731 |
| 900×560 | 720×526 | 864×526 | 152 / 弹性，摘要收进「查看变更（n）」，medium | 常驻，y 498 |
| 760×560 | 720×526 | 730×526 | 分区选择框 + 表单，narrow | 常驻，y 498 |

「查看变更」在较窄时从右侧滑出 320 宽面板，内容与宽屏摘要栏相同（本次更改、需处理、已生效、将呈现的信息）。

## 验收数据（vite dev + `?mock&r5`，1280×800，简中深色；基线 `3f74330` 用同一份模拟层）

### A12 快速创建、团队缺项、编辑保留（通过）

| 场景 | 基线 | R5 |
| --- | --- | --- |
| 本机快速创建：选「本机」、填名称、在同一屏选已有代理「办公室出口」、创建 | 需在「常规」与「代理」两个页签间切换 | 一屏完成，1 次 `save_profile`，0 次 `save_proxy`；新行 `proxy=x4`、`project_id=null`（`a12-1-quick-local.png`） |
| 团队、无打开项目、两个团队项目、没选项目和代理 | 「创建」禁用，脚注只说「请在常规标签页中选择项目」，缺代理不提（`base-a12-team-missing.png`） | 保存栏「2 项需要处理 · 为这个团队环境选择项目。定位字段」；点「创建环境」焦点落到 `#p-project`；选好项目再点，焦点落到 `#p-proxy`（`a12-2-*`）；完整模式导航：常规有改动点，代理徽标 1；选好代理后 1 次提交，载荷 `project_id=p-team2`、`proxy_id=x4` |
| 编辑「回归检查-2」，依次切到网络、设备、自定义设置、账号、扩展、高级、常规 | — | 改动数 0（只切分区不算改动） |
| 只改名称后保存 | — | 改动数 1；载荷 `project_id=p-local`、备注「R5 备注：不要清掉」、两条启动页、`fp_seed=918273645`、`overrides={cores:8}`、`last_opened_at` 原值、`proxy_id=px-same`，只读字段未回写（`a12-3-edit-renamed.png`） |
| 团队「环境-5」，授权缺 `edit_proxy` | 网络页签可改，保存时才被服务端拒绝 | 网络分区整组只读并说明「你的授权不包含修改这个环境的代理」（`a12-4-perm-readonly.png`） |

### A13 保存边界（通过）

| 场景 | 基线 | R5 |
| --- | --- | --- |
| 内联代理 exit-b.example.test:1080 存成功、环境保存失败（`saveFail=1`），再点一次 | 代理建了 2 个（`new-…` ×2），`save_proxy` 2 次 | 失败后草稿保留（名称、地址、端口都在），保存栏「模拟：环境保存失败… · 代理「exit-b.example.test:1080」已保存，重试时复用」，网络分区说明已保存；重试后 `save_proxy` 仍 1 次、代理 1 个，新环境指向它（`a13-1-profile-failed.png`） |
| 环境保存超时，其实已写入（`saveTimeout=1&saveLands=1`），用户再点 | 报「the agent did not answer」，再点建出第二个同名环境（2 行） | 显示「没有收到回答…正在核对是否已保存」，自动核对找到新记录，按已保存结束；只有 1 行（`a13-2-unknown-checking.png`） |
| 环境保存超时，没有写入（`saveTimeout=1`） | — | 核对为「没有建成。草稿完好，请再次保存」；再存一次只建 1 行（`a13-3-unknown-absent.png`） |
| 同一帧点三次「创建」 | 建出 3 行 | 1 行（同步闩） |
| 编辑中在「账号」分区保存账号 shop.example.test，再改标签、点「取消」 | 直接关闭，没有任何提示 | 离开提示「放弃 1 项未保存的更改？」，列出「账号「shop.example.test」已保存」，初始焦点在「继续编辑」，按钮为继续编辑 / 放弃未保存更改 / 保存；Esc 只关提示、编辑器仍在；放弃后标签未改、账号保留（`a13-5-leave-applied.png`） |

### A14 导入与批量创建（通过）

CSV 8 行：有效、无效时区、与第 2 行同名、与已有「环境-5」同名、无效网址、`csvFail` 一次、`csvTimeout`（已写入）、有效。

| 场景 | 基线 | R5 |
| --- | --- | --- |
| 预览 | 只显示列映射与前 5 行；按钮「创建 8 个」 | 「导入到：本机」；有效 4 · 错误 2 · 重复 2；错误行「第 3 行 时区：「Mars/Base」不是时区」「第 6 行 启动网址：「not a url」不是网址」；重复「第 4 行 与第 2 行重名」「第 5 行 已有同名环境」；按钮「创建 4 个」，重复行需勾选才导入（`a14-1-csv-preview*.png`） |
| 执行 | 8 次 `save_profile`：错误行与重复行都建了（两个「R5 导入-1」、两个「环境-5」，时区存成 Mars/Base）；第 8 行报失败但其实已建好；没有重试 | 4 次 `save_profile`；结果「已创建 2 个 · 位于 本机」，完成 2 · 失败 1 · 跳过 4 · 未知 1，逐行列出源行与原因（`a14-2-csv-result*.png`） |
| 核对结果 → 只重试失败项 | — | 核对后第 8 行「已核对：已经建好」，完成 3；重试只派发第 7 行（「R5 导入-4」第 2 次写入），完成 4；最终行：导入-1、4、5、6 各 1 个；`save_profile` 总计 5 次（`a14-3-*`） |
| 关闭对话框后 | — | 活动中心保留这一批：「CSV → 本机」，完成 4 · 跳过 4（`a14-4-csv-activity*.png`） |
| 模板「店铺模板」批量 5 个，第 3 个失败 | 「已创建 4 个，1 个失败」，只有「完成」按钮（`base-a14-template.png`） | 完成 4 · 失败 1；只重试失败项发出 `create_profiles(1, "店铺 3", name_exact)`，名称与预期一致，最终店铺 1–5 各一个（`a14-5/6/7-*`） |
| 模板批量 4 个整次超时（第 2 个没写入） | — | 4 项都是「结果未知」，此时没有「只重试失败项」；核对后 1、3、4 完成、2 失败（「没有建成，可以放心重试」）；重试只建「店铺 2」，最终 4 个（`a14-8/9-*`） |
| 其他反检测浏览器导入（模拟来源 3 个，其中「环境-6」与本机同名，「来源-C」写入超时） | 全部默认勾选 | 「环境-6 · 已有同名环境」默认不勾；结果完成 1 · 未知 1，核对后「来源-C」完成并注明「Cookie 未确认导入」（`a14-ad-*`） |

900×560 下 CSV、模板两组流程重跑一遍，计数与上表相同（`a14-*-900.png`）。

### 自动化测试

`npm test` 117 项通过（新增 `editor.test.ts` 15 项、`imports.test.ts` 6 项）；`npx tsc --noEmit -p .` 通过；`cargo test -p xiumbrowser-desktop` 62 通过、1 失败，失败项是已知的 `automations::tests::the_shipped_packages_run_on_this_build`（与本轮无关）。

## 原生窗口

`tauri dev`（本机模式真实数据，1280×800）。只新建、编辑、删除一个虚构名称的临时环境 `R5-TEMP-fictional`，未碰 Claude-2、Claude-New 与任何代理：

1. 「新建环境」打开快速模式：名称、代理（已有代理，默认「已保存」）、允许无代理、设备摘要（本机系统、未被使用的机型）、「完整配置」入口与常驻「创建环境」（`native-2-quick.png`）。不选代理直接创建，1 次提交，列表出现新行「无代理 · 需要处理 · 去修复」（`native-3-created.png`）。
2. 点「去修复」直接进入完整模式的「代理」分区：152 导航（账号、扩展标「即时生效」）、表单、248 摘要与指纹预览（`native-4-edit-network.png`）。
3. 勾选「允许无代理打开」后按 Esc：离开提示「放弃 1 项未保存的更改？」，焦点在「继续编辑」（`native-5-leave.png`）；点「保存」，行变为「无代理 · 本机 / 空闲 / 打开」（`native-6-saved.png`）。
4. 行菜单删除 → 回收站 → 永久删除，回收站清空（`native-7..11-*.png`）。

启动期间出现两次本次启动的调试版 `xiumbrowser-agent` 的钥匙串授权框，已允许。结束后退出了 `tauri dev`、桌面壳与本次启动的 `target/debug/xiumbrowser-agent serve`，释放 `/tmp/xb-app.lock`。

原生检查中发现快速模式设备摘要直接显示了显卡的完整渲染串（真实机型目录的 `gpu` 字段是 ANGLE 串），已改为与目录卡片相同的显卡名。

## 证据文件

截图 `/tmp/xb-r5/shots/`：`a12-*`、`a13-*`、`a14-*`（含 `-900`）、`layout-{1280,900,760}-{dark,light}-{quick,full,sheet}.png`、基线 `base-a12-team-missing.png`、`base-a14-{csv,template}.png`、`before-{new,edit}-{1280,900}.png`、原生 `native-*`。数据 `/tmp/xb-r5/{a12,a13,a14,a14-ad,base,layout}.json`。脚本 `/tmp/xb-r5/{a12,a13,a14,ad,layout,base}.mjs`、`lib.mjs`（puppeteer-core 在仓库外）。

## 保守决定（文档未定、用户不在）

- 新建时默认快速模式；从网络异常进入或编辑已保存环境默认完整模式。快速模式只隐藏轮换链接与检测服务两项，其余设置在「完整配置」里，草稿不丢。
- 新建时有已保存代理默认「已保存」，一个都没有才默认「配置」（现配）；用户动过网络设置后不再替他切换。
- 导航沿用现有七分区的名称（「代理」「机型设置」），没有改成线框里的「网络」「自定义设置」，避免与代理页、内核文案不一致；「账号」「扩展」标「即时生效」。
- 默认名随界面语言（「未命名环境」/「Untitled」…），名称为空时提前说出会保存成什么。
- 有阻断项时「保存」按钮不禁用：点击只定位到第一个缺项、不提交；结果未知未核对时按钮禁用。
- 半成品内联代理是阻断项（原来会被悄悄忽略），给出「定位字段」与「丢弃代理草稿」两种显式处理。
- 已存好的内联代理在用户取消时不自动删除，只列为已生效项（删除是不可逆写入，留给用户在代理页处理）；没有加「查看代理」按钮，避免 App 增加跳转接线。
- 已有权限按服务端下发的逐项权限只读：缺 `edit_proxy` 网络分区只读，缺 `edit_profile` 常规分区只读；本机环境不受限。
- CSV 未知机型、无效时区、无效启动网址改为错误行（原来机型会被悄悄换成随机、时区原样写入）；重复行默认不导入，勾选后才导入且只新增不覆盖。
- CSV 未指定机型时按本机系统抽机型：原代码 `p.os === host` 永远不成立（`os` 形如「macOS 15」），实际从全部机型里抽，现改为前缀匹配，与注释和 agent 的 `pick_weighted_on` 一致。
- 批量创建首轮仍是一次调用（agent 一次循环建完并装模板扩展），所以首轮各项同时「派发」，取消对首轮无效；重试逐项进行。
- 导入与批量创建不弹出活动面板，对话框内显示同一批次的结果，关闭后在活动中心继续。
- 结果未知的判断偏保守：连接失败（`Cannot reach`）也按未知处理，宁可多核对一次。

## 待验证与已知限制

- 「创建并打开」（docs/27a §3）未做：需要保存接口返回可信 ID 并接入 App 的打开执行器，留待后续。
- 离开保护覆盖遮罩、Esc、取消、×；切页、切环境、系统关闭窗口未接入（编辑器是模态层，界面上无法切页；原生菜单与关闭窗口的拦截需要 App 与壳配合）。
- 团队模式的批量创建、模板重试与核对只在模拟层验证；真实团队服务器上 `create_profiles` 的 `name_exact` 分支、`clone_profile` 单个复制的命名与服务端一致性需实测。
- 其他反检测浏览器导入只在模拟层验证（需要各厂商 API）。
- 长语言（德、俄）下导航与保存栏的截断、Windows WebView2 表现待看。

## 合并注意

与并行分支可能冲突的文件：`App.tsx`（ProfileDialog 的 `onSaved` 压成一行；BulkProfiles / CsvImport / AntidetectImport 各加 `activity={center}`；ActivityPanel 加 `onReconcile`）、`components/ProfileDialog.tsx`（整体重写）、`components/Logins.tsx` 与 `ProfileExtensions.tsx`（各加可选 `onApplied`，R7 若改这两个文件需保留）、`workspace/batches.ts`、`hooks/useActivity.ts`、`components/workspace/ActivityPanel.tsx`、`StatusFooter.tsx`、`api.ts`（只在文件末尾追加，R9 也在末尾追加，按顺序拼接即可）、`src-tauri/src/commands.rs`（`create_profiles` 签名与团队命名）、`main.tsx`（一行 import）、`i18n.ts` 与 15 个语言文件（各块末尾追加 93 个键）、`dev/tauriMock.ts`。未改 `Proxies.tsx`、`ProxyForm.tsx`、`MihomoImport.tsx`、agent 与服务端。

`hostOs` 仍从 `components/ProfileDialog.tsx` 再导出，旧的 `import { hostOs } from "./ProfileDialog"` 继续可用。

## 回退

按提交逆序回退；存储格式与本地偏好键未改。`create_profiles` 的新参数可选，回退桌面端或壳任一侧都不影响另一侧（旧前端不传、旧壳忽略多余参数，重试会多出序号）。
