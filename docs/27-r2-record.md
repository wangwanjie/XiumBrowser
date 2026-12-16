# R2 代理隐私与来源｜交付记录

基线 `e12b015`（`refactor/ui-workspace`，含 R1）· 2026-12-17 · 任务 R2 · 用例 N01–N04。上游：[27-ui-refactor.md](27-ui-refactor.md) R2 行、[27b-proxy-routes.md](27b-proxy-routes.md) §1.1–1.4 与 §4。

按文档建议分两次提交：`09df4e5` 先修标题脱敏（§1.1，N01）；`fd151d0` 再打通诊断来源、草稿检测与结果失效（§1.2–1.4，N02–N04）。

## 改动边界

| 文件 | 内容 |
| --- | --- |
| `desktop/src/redact.ts`（新） | 统一的允许字段与脱敏：`summaryFromUrl` / `summaryFromFields` 只取协议、主机、端口；`secretsOf` 汇总口令、WireGuard 配置（含其中的密钥行）、Mihomo 节点（含 JSON 字符串值）、轮换链接（整条、路径段、查询值）、检测地址（认证段、查询值）；`redactText` 去掉已知秘密及其 base64url / base64 / URL 编码形式，再按形状去掉 URL 认证段、名字像密钥的查询参数和 40 位以上的不透明长串；`urlCarriesSecret` 识别检测地址里的密钥 |
| `desktop/src/proxyDiagnostics.ts`（新） | 诊断标题 `diagnosisHeading`（已保存用别名，草稿固定「网络诊断 · 当前草稿」，副标题解析失败回退「代理配置」）、`reportText` 复制摘要、`redactDiagnosis`；检测目标 `ProxyTarget` 与 `validateTarget`；`planCheck` 决定测已保存节点、测草稿或阻止；`nextRevision` 单调代次、`createRequestGate` 冻结与丢弃迟到结果、`currentEntry`、`resultLabel`；`profileDiagnosis` 环境行诊断 |
| `desktop/src/hooks/useDraftCheck.ts`（新） | 表单检测状态：指纹变化即代次加一，旧结果失去显示 / 预览 / 保存资格；API 拒绝、超时转成失败结果并恢复按钮 |
| `desktop/src/proxyAction.ts` | 新增 `settleCheck`：轮换成功后复测失败保留 `afterRotation`、出口置空（「出口待确认」），普通失败保留原出口 |
| `desktop/src/api.ts` | `checkProxy(target, checkerUrl)`、`diagnoseProxy(target, checkerUrl)`，发出前 `validateTarget`；返回类型提为 `ProxyCheck` |
| `components/NetworkReport.tsx` | 入参改为冻结的 `target` 与标题来源 `label`；标题 / 副标题 / `aria-labelledby` / `aria-describedby` / 错误 / 步骤详情 / 复制摘要统一脱敏；副标题注明对象与完成时间；新增「复制摘要」 |
| `components/ProxyForm.tsx` | 按 `planCheck` 选意图，按钮「检测已保存节点 / 检测当前草稿」；团队草稿改地址仍沿用已保存凭据时按钮禁用并说明；结果注明对象与时间、随草稿失效；保存只取当前代次的检测值；诊断目标点击时冻结；检测地址带密钥时提示 |
| `components/ProfileDialog.tsx` | 内联代理检测改用 `useDraftCheck`，指纹含模式、来源、协议、地址、端口、认证、节点、检测服务；预览时区、保存的国家与出口只取当前代次结果；用户在时区栏固定的值不受影响 |
| `App.tsx` | 见下方「易冲突文件」。2144 → 2130 行 |
| `components/Proxies.tsx` | 见下方「易冲突文件」 |
| `src-tauri/src/commands.rs` | `check_proxy` / `diagnose_proxy` 改收 `target`；`parse_proxy_target` 校验互斥、来源必填、共享拒绝（`err.proxySharedCheck`）；`agent_params`：本机已保存节点交给 Agent 读取并记录，团队节点在壳内按权限取凭据（服务器照常记揭示）且不带 ID，团队草稿借用凭据时 `same_target` 核对协议 / 主机 / 端口，不同则 `err.proxyDraftAddressChanged`；删除旧 `resolve_proxy_url` |
| `agent/src/ipc.rs` | `local_record`：只在 `url` 为空、`origin` 缺省或 `local` 时按 ID 读取与记录；`proxies.check` / `proxies.diagnose` 移为独立方法并装箱（调试构建下 dispatch 的 future 过大，HTTP API 测试线程会栈溢出）；`reqwest_failure` 回退文字不带 URL |
| `agent/src/main.rs`、`wireguard.rs`、`diagnose.rs` | 缺协议头的地址报错不回显原文；WireGuard 配置报错只给行号与键名；检测请求错误去掉 URL（检测地址可能带令牌） |
| `dev/tauriMock.ts` | 本机与团队同 ID 同名节点、检测与诊断（诊断步骤故意回显请求 URL）、轮换、保存、`slow` / `rotate=fail` 参数、本机记录计数 |
| `i18n.ts`、`locales/*.ts` | 13 个新键 × 18 种语言，插在 `net.running` 之后 |

未改：`styles.css`、`Sidebar.tsx`、`ProfileTable.tsx`、`MihomoImport.tsx`、`agent/src/store.rs`、`agent/src/mihomo.rs`、`agent/src/mihomo_nodes.rs`、`LocalProxy` 类型、服务端。

### 易冲突文件的确切改动

`desktop/src/App.tsx`：
- import 行：`proxyAction` 增加 `settleCheck`；新增 `import { profileDiagnosis } from "./proxyDiagnostics";`、`import { redactText } from "./redact";`。
- 切换代理作用域的 effect（`setProxyActions(new Map());` 之后）新增 `setNetFor(null);`。
- `runProxyAction` 内：`api.checkProxy("", null, proxyId, origin)` 改为 `api.checkProxy({ intent: "saved", origin, id: proxyId })`；成功 / 失败两处 `setProxyActions` 的对象字面量改为 `settleCheck(...)`，错误文字经 `redactText`，复测失败加「出口待确认 · 」前缀。
- 网络诊断：`<NetworkReport proxy={netFor.proxy} … />` 改为 `<NetworkReport {...profileDiagnosis(netFor.origin, netFor.proxy)} … />`。

`desktop/src/components/Proxies.tsx`（2 行）：`<ProxyForm>` 增加 `origin={local ? "local" : "team"}`；出口单元格在「正在检测」行后增加 `check.status === "error" && check.afterRotation` 时显示「出口待确认」。

## 复现前后

| 用例 | 修复前 | 修复后 |
| --- | --- | --- |
| N01 | 新建代理点「诊断」，标题为「网络 — socks5://bob:XB-SECRET-MARKER-7f3a@exit-a.example.test:1080」（基线代码 + 同一模拟层截图）；Agent 对缺协议头地址报 `expected scheme://, got "…"`，WireGuard 格式错误引用整行 | 标题「网络诊断 · 当前草稿」，副标题「socks5 · exit-a.example.test:1080 · 当前草稿 · 时间」；诊断错误详情里的请求 URL 显示为 `socks5://•••@…`，检测地址为 `?token=•••`；检测失败提示、复制摘要、辅助功能名称均无标记串；编辑已保存节点时标题为「网络 — 同名节点」 |
| N02 | 环境行诊断只传代理 ID，Tauri 来源缺失时按壳模式走团队凭据读取；Agent 收到团队 ID 也会在本机存储里查找并记录 | 团队行请求 `{saved, team, px-same}`，本机行 `{saved, local, px-same}`；团队诊断后本机记录写入 0 次，本机诊断写入 1 次；切换账号 / 服务器时关闭诊断窗口；共享来源返回「暂不支持」 |
| N03 | 表单检测同时传输入 URL 与 `editing.id`，没有区分测草稿还是测已保存 | 团队节点改地址、凭据留空：按钮禁用并提示「地址已修改，已保存的凭据不会发往新地址…」；输入新凭据后测草稿（不带 ID、不借用凭据）；改回原状为「检测已保存节点」；只改检测服务则借用凭据测草稿、后端核对地址；本机节点测草稿后原节点记录保持为已保存检测的结果；取消后列表不变 |
| N04 | 内联代理 A 检测中改为 B，A 返回后在 B 地址下显示 DE / Europe/Berlin，预览按 Berlin，保存的 exit-b 节点写入 `last_country=DE`（基线代码 + 同一模拟层复现） | B 返回后显示 FR / Paris，A 迟到被丢弃；预览取 Europe/Paris；改端口后结果消失、预览回到跟随出口；改回原值也不复用旧结果；切到「已保存」再切回，旧结果不显示；保存的 exit-b 节点为 FR；轮换成功后复测失败，代理页显示「出口待确认」，出口为「—」 |

## 验证

- `npm test`：41 项全部通过（新增 `tests/redact.test.ts` 7 项、`tests/proxyDiagnostics.test.ts` 11 项，含 N01、N03 两项基线复现）。
- `npx tsc --noEmit -p .`：通过。
- `cargo test -p xiumbrowser-agent`：357 通过、1 失败、5 忽略。失败项 `relay::tests::a_listed_private_address_is_dialled_from_this_machine` 在基线 `e12b015` 上同样失败（本机网络环境返回 502），与本次改动无关。新增 `only_a_proxy_saved_here_is_read_and_recorded_by_id`、`a_refused_address_is_not_quoted_back`、`a_malformed_line_is_named_by_number_not_quoted`。
- `cargo test`（`xiumbrowser-desktop`）：62 通过、1 失败。失败项 `automations::tests::the_shipped_packages_run_on_this_build` 在基线上同样失败。新增 `proxy_target_tests` 4 项。
- `cargo build`：两个 crate 通过。
- 界面（`vite --port 5285` + `?mock`，1280×800，简中深色，无头 Chrome 经 CDP 驱动，脚本断言页面文字、`aria-*`、`title` 与复制内容中均无 `XB-SECRET-MARKER-7f3a` 及其编码）：N01–N04 如上表。修复前对照用基线代码 + 同一模拟层在 5286 端口复现。

## 待验证

- 原生：未运行 `tauri dev`（验收期间另一工作树持有 `/tmp/xb-app.lock`）。Tauri 命令参数（`target`、`checkerUrl`）的反序列化、真实 Agent 的诊断与记录路径只有单元测试和模拟层覆盖；建议用指向本机端口的虚构代理补一次原生检测与诊断。
- 团队真实服务器：团队凭据揭示与审计沿用原 `stored_proxy_credentials`，未连真实服务器验证。
- 开发模式下 React 严格模式会让诊断窗口在挂载时请求两次（第一次被取消）；生产构建只请求一次。
- 多语言长文案的截断留待 R3 统一检查。

## 已知限制与保守决定

- 共享来源（「共享给我的」环境）的代理检测与诊断明确返回「暂不支持」。修复前这条路径会按壳模式落到团队凭据读取，权限语义不清；补上共享授权的检测接口前保持关闭。
- 团队节点改了地址、凭据栏留空时一律阻止检测，即使该节点实际没有凭据（表单无从得知）。用户可输入凭据或先保存。只填登录名或密码其中一项同样阻止，避免把另一半旧凭据混进草稿。
- 本机节点「与已保存一致」时测已保存节点并更新其最近结果；任何字段不同就测草稿，结果只留在编辑器。旧壳若仍发送「URL + ID」，新 Agent 只测 URL、不再记录。
- 脱敏按「已知秘密 + 形状」处理，40 位以上的不透明长串一律隐去，可能误伤个别长路径；名称像密钥的查询参数（含 `code`、`hash`）的值一律隐去。
- 指纹在内存中包含口令原文，仅用于比较，不显示、不记录、不持久化。
- 服务端权限语义、加密链与凭据揭示审计未改。

## 回退

两次提交互相独立的部分可分别回退：`git revert fd151d0` 撤回来源与草稿检测（同时恢复旧的 `check_proxy` / `diagnose_proxy` 签名，前后端需一起回退）；`git revert 09df4e5` 撤回脱敏。数据与存储格式未改，无需迁移。
