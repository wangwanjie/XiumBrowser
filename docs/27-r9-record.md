# R9 双跳线路可行性实验｜交付记录

基线 `b562728`（`refactor/ui-workspace`，含 R1–R3、R2、R8）· 2026-12-17 · 任务 R9（后端部分）· 用例 N08–N14。上游：[27b-proxy-routes.md](27b-proxy-routes.md) §3、§4；[27-ui-refactor.md](27-ui-refactor.md) 任务表 R9 行与 §4；[27-r2-record.md](27-r2-record.md)（检测与诊断已按「已保存 / 当前草稿」意图拆分、显式来源）。

本轮按文档的「建议实验顺序」只做后端：能力清单、旧版访问用例与失败矩阵 → Agent 双跳中继 → 存储与兼容 → 实验开关 → IPC 与 Tauri 窄命令、`api.ts` 类型。线路页与代理资产页（R6）不在本轮，界面未改。

## 1. 能力清单

后端只声明一种受控组合，由 Agent 的 `routes.capabilities` 返回，新壳据此决定是否展示线路相关入口；旧 Agent 不认识这个方法，返回「unknown method」，新壳按「不支持线路」处理。

| 项 | 首版取值 |
| --- | --- |
| 跳数 | 固定 2：入口 → 出口，顺序不可交换（交换即新建修订版并重新验证） |
| 协议组合 | 仅 `https` + `https`：两端都是 HTTPS 代理，各自按系统信任的根证书校验（与单跳 `https://` 代理同一份配置，不提供跳过校验的开关） |
| 来源 | 仅 `local`；入口与出口必须是本机两个不同的、未删除的已保存节点 |
| 拒绝 | 同节点自引用、地址相同的两跳、嵌套线路（节点本身是线路占位）、跨来源、未支持协议（http / socks5 / wireguard / mihomo）、缺节点 |
| 实验开关 | `XIUMBROWSER_EXPERIMENT_ROUTES=1`（Agent 进程环境变量），默认关闭 |
| 失败策略 | 任一阶段失败终止本次连接，浏览器得到 502；不直连、不跳过节点、不换出口、不降级加密 |
| Mihomo 导入 | 不变：`dialer-proxy` 仍被剔除，线路只能由两个已保存节点显式组成 |

## 2. 连接阶段与失败矩阵（N10）

连接按固定顺序分 5 个阶段，整线检测再加一步最终验证。每个阶段失败都带 `stage + fault`，后续阶段标记「未执行」。

| 阶段 | 做什么 | 失败时的归因 |
| --- | --- | --- |
| `entry_connect` | TCP 连接入口 | 入口不可达（`entryUnreachable`）/ 入口超时（`entryTimeout`） |
| `entry_tls` | 与入口 TLS，校验入口证书 | 入口证书异常（`entryCertificate`）/ 入口不是 TLS（`entryProtocol`）/ 入口 TLS 失败 / 超时 |
| `entry_tunnel` | 经入口 CONNECT 到出口，带入口登录 | 入口认证失败（`entryAuth`）/ 入口拒绝连到出口（`entryRefusedExit`）/ 超时 |
| `exit_tls` | 在入口隧道内与出口 TLS，校验出口证书 | 出口证书异常（`exitCertificate`）/ 出口不是 TLS / 超时 |
| `exit_tunnel` | 经出口 CONNECT 到检测服务（或网站），带出口登录 | 出口认证失败（`exitAuth`）/ 超时（`exitTimeout`）/ 出口拒绝连到检测服务 → **验证未完成**（`checkerUnreachable`，无法区分出口故障与检测服务故障） |
| `verify`（仅检测） | 经整条线路请求检测服务，读出口地址 | 检测服务不可用或答非所问 → **验证未完成**（`checkerUnavailable`） |

结果三态：`passed`（全部通过）、`failed`（可归因到某个节点的故障）、`incomplete`（节点都通过了，但最终验证没有完成）。只有 `passed` 能让修订版成为可启动的版本。

## 3. 存储与兼容设计

### 3.1 选择：占位节点 + 数据库触发器

线路绑定写成 `profiles.proxy_id` 指向一个**线路占位节点**：`proxies` 表中 `id = 'xbroute-<线路 ID>'`、`kind = 'xbroute'`、`host = 'xiumbrowser-route.invalid'`、`port = 9`、无登录。`NetworkBinding` 由这一列与 `allow_no_proxy` 推出，四种状态天然互斥：

| 绑定 | 存储 |
| --- | --- |
| 单节点 `single` | `proxy_id` 指向普通节点 |
| 线路 `route` | `proxy_id` 指向线路占位，`allow_no_proxy = 0`（触发器强制） |
| 本机授权直连 `direct` | `proxy_id IS NULL AND allow_no_proxy = 1` |
| 待配置 `pending` | `proxy_id IS NULL AND allow_no_proxy = 0` |

为什么安全：

1. **旧程序读到的是「一个它不支持的代理」，不是「没有代理」。** 旧 Agent 启动时 `Proxy::url()` 得到 `xbroute://xiumbrowser-route.invalid:9`，`parse_upstream` 报 `unsupported proxy scheme "xbroute"`，启动被拒绝；地址是保留的 `.invalid` 名称，即使有人把协议改成 http 也解析不到任何主机。旧界面里这个环境显示为绑定了名为「线路：…（需新版本）」的代理，复制、编辑时原样带回同一个 `proxy_id`。
2. **旧程序无法改写或删除绑定。** 迁移时在数据库里建触发器，旧程序的 SQLite 同样执行：
   - 修改占位节点的协议、地址、端口、登录、口令、名称、检测地址、删除标记，或硬删除它 → `RAISE(ABORT, 'XiumBrowser route placeholder …')`；
   - 把线路环境的 `proxy_id` 改成别的值、把别的环境改绑到占位、或让线路环境 `allow_no_proxy = 1` → 拒绝；
   - 新插入一行（复制、导入）可以带占位，但必须 `allow_no_proxy = 0`；
   - 软删除被线路当前版本或待发布版本引用的节点 → 拒绝；外键阻止硬删除。
   新 Agent 自己需要改这些行时，在同一个事务里写入 `route_write_unlock` 再删除；旧程序不知道这张表，事务外也看不到未提交的解锁行。
3. **节点配置代次在数据库里递增。** `proxies.config_rev` 由触发器在协议、地址、端口、登录、口令、检测地址变化时加一，旧程序编辑节点同样会让引用它的线路验证失效（「需要重新验证」）。口令每次保存都重新加密，旧程序原样保存也会加一，偏保守；新 Agent 在口令明文不变时保留原密文，不会误判。证书策略目前固定为系统根证书、没有可配置字段，以后增加时同样纳入触发条件。
4. **新表只被新代码读取。** `routes`、`route_revisions`、`route_checks`、`route_write_unlock` 对旧程序不可见，旧程序的迁移只做 `CREATE TABLE IF NOT EXISTS` 与 `ADD COLUMN`，不重建 `profiles`（重建只在 `project_id` 仍为 NOT NULL 的极旧库上发生，新库不会触发）。

另一种方案（新表存绑定、`proxy_id` 置空）被否决：旧程序把它读成「没有代理」，编辑保存时会写入别的节点或勾上直连授权，正是文档要避免的情形。

### 3.2 对象与字段（本机，`origin = local`）

| 对象 | 实现 |
| --- | --- |
| `Route` | `routes(id, origin, name, active_revision, head_revision, created_at, updated_at, deleted_at)`；状态由修订版推出：`pending`（无可用版本）/ `active` / `stale`（节点代次已变）/ `deleted` |
| `RouteRevision` | `route_revisions(route_id, revision, entry_node_id, exit_node_id, entry_rev, exit_rev, checker_url, created_at, checked_at, check_state)`；节点引用外键到 `proxies`；`entry_rev / exit_rev` 是检测通过时节点的配置代次 |
| `NetworkBinding` | 见上表，由 `proxy_id` 与 `allow_no_proxy` 推出，`profiles.list` 的每行附 `network` 字段 |
| `RunSnapshot` | 运行中的环境在内存里保留启动时采用的线路 ID、修订版与两个节点的配置代次，`profiles.list` 的每行附 `network_run`；中继持有启动时构造的不可变计划，编辑线路或节点不影响已运行会话 |
| `RouteCheck` | `route_checks(id, route_id, revision, operation_id, stage, code, duration_ms, checked_at, outcome)`，每次检测每个阶段一行；字段白名单，不含地址与凭据 |

## 4. 旧版访问用例

旧程序 = `main` 上 `f8daee0` 的代码。每条都要求：不把线路绑定读成「无代理 / 直连」，不改写绑定，启动明确失败。

| 编号 | 组合 | 操作 | 期望 |
| --- | --- | --- | --- |
| C1 | 旧程序直接打开新数据 | 启动迁移、列出环境与代理 | 正常打开；线路环境显示绑定了占位代理 |
| C2 | 同上 | 启动线路环境 | 拒绝：`unsupported proxy scheme "xbroute"`，未建中继、未直连 |
| C3 | 同上 | 编辑线路环境原样保存 | 绑定不变 |
| C4 | 同上 | 编辑线路环境，改选别的节点 / 勾直连 | 触发器拒绝，绑定不变 |
| C5 | 同上 | 复制线路环境 | 副本同样绑定线路，`allow_no_proxy = 0` |
| C6 | 同上 | 编辑或删除占位节点；删除线路引用的节点 | 触发器拒绝 |
| C7 | 同上 | 编辑线路引用的节点地址 | 允许，`config_rev` 加一，新程序随后报「需要重新验证」 |
| C8 | 同上 | 导出项目再导入 | 导入的占位成了普通的 `xbroute` 节点，启动同 C2；新程序拒绝导出含线路绑定的项目 |
| C9 | 同上 | 回收站：删除、恢复、清除线路环境 | 恢复后仍是线路绑定；清除后占位保留 |
| C10 | 旧壳 + 新 Agent | 旧界面的保存、复制、删除节点、检测、启动请求 | 与 C3–C6 相同的结果；检测占位节点走整线检测；开关关闭时启动返回 `err.routeExperimentOff` |
| C11 | 新壳 + 旧 Agent | 线路命令 | 旧 Agent 返回 `unknown method`，新壳映射为 `err.routesUnsupported`；已有线路环境的启动同 C2 |

## 5. 实现与提交

| 提交 | 内容 |
| --- | --- |
| `c06996e` 文档 | 本记录的能力清单、阶段与失败矩阵、存储隔离设计、旧版访问用例 |
| `40897c9` 中继 | `relay.rs`：`Upstream::Route(Arc<RoutePlan>)`、`HttpsHop`、`RouteStage`、`RouteFault`、`RelayError::Route`、`Conn::Chain`；`tls_to_proxy_with` 改为泛型以便在入口隧道里再做一次 TLS；`trace_route` 供整线检测取阶段耗时。`route_testkit.rs`（仅测试）：进程内测试 HTTPS 代理、检测服务、回显服务 |
| `fc53854` 存储与兼容 | `store/routes.rs`：表、触发器、线路与修订版读写、检测记录、四态绑定；`store.rs`：`config_rev` 列、占位节点保护、口令明文不变保留原密文、触发器错误转稳定码；`transfer.rs`：导出 / 导入遇线路绑定整体拒绝 |
| `a08cef7` 网络计划与 IPC | `routes.rs`：开关、能力清单、`validate_hops`、`plan`（启动 / 检测共用）、`check`、`publish`、`bind`、`describe`；`ipc.rs`：启动接入计划与运行快照、`routes.*` 与 `profiles.bindNetwork`、环境列表的 `network` / `network_run`、旧检测与诊断入口遇占位改做整线检测、新建环境直接写占位按绑定规则核对；`routes_e2e.rs` 端到端测试 |
| `aa04b3e` 桌面端 | Tauri 窄命令 8 个、线路环境上传团队拒绝；`api.ts` 末尾追加类型与 `routesApi` |
| `9a45efd` 测试 | 旧壳 IPC 重放；旧程序直接打开新数据的夹具与复核（默认忽略） |

## 6. 留给线路页 / R6 的接口

Tauri 命令（都要求 `origin: "local"`，`api.ts` 的 `routesApi` 已封装）：

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `route_capabilities` | `origin` | `RouteCapabilities` |
| `list_routes` | `origin, includeDeleted?` | `RouteList`（`experiment` + `RouteSummary[]`，含版本、两节点摘要、检测状态、绑定 / 回收站 / 运行中数量、是否有待发布版本） |
| `save_route` | `origin, route: RouteDraft`（`id?, name, entry_id, exit_id, checker_url?`） | `RouteSummary`；编辑时节点或检测服务变化产生新的待验证版本 |
| `delete_route` | `origin, id` | 仍有环境绑定或正在运行时 `err.routeInUse` |
| `check_route` | `origin, id, revision?, checkerUrl?` | `RouteCheckReport`（`outcome`、`failed_stage`、`code`、6 个阶段的状态与耗时、出口事实） |
| `publish_route` | `origin, id, revision` | 只发布通过验证且节点代次吻合的版本 |
| `route_checks` | `origin, id, limit?` | `RouteCheckRow[]` |
| `bind_profile_network` | `origin, profileId, binding: NetworkBinding` | `{ network }` |

环境列表每行新增 `network: NetworkBinding` 与 `network_run: RouteRunSnapshot | null`。`LocalProxy.kind === ROUTE_PROXY_KIND`（`"xbroute"`）的行是线路占位，节点列表与选择器需要过滤或分组。稳定错误码：`err.routeExperimentOff`、`err.routesUnsupported`、`err.routeOrigin`、`err.routeInvalid`、`err.routeSameNode`、`err.routeNested`、`err.routeUnsupported`、`err.routeNodeMissing`、`err.routeCredentials`、`err.routeMissing`、`err.routeUnverified`、`err.routeStale`、`err.routeInUse`、`err.routeTeam`、`err.routeBindingLocked`、`err.routeBindingInvalid`、`err.routePlaceholderLocked`、`err.routeNodeInUse`、`err.routeExport`、`err.routeImport`；检测阶段代码见 §2 与 `RouteFailureCode`。均未加入 i18n（界面未接入）。

## 7. 验收矩阵 N08–N14

自动化证据都在 `cargo test -p xiumbrowser-agent`：`relay::route_tests`（11 项）、`store::routes::tests`（6 项）、`routes::tests`（3 项）、`routes_e2e::a_two_hop_route_end_to_end`、`routes_e2e::an_older_shell_cannot_turn_a_route_into_no_proxy`。两个测试 HTTPS 代理在 127.0.0.1，证书来自仓库测试 CA，只把 `*.example.test` 映射到本机端口，未登记的名称回 502；登录为虚构值（`XB-R9-ENTRY-SECRET` 等）。

| 编号 | 状态 | 证据与说明 |
| --- | --- | --- |
| N08 | 后端通过，界面待做 | 合法双跳保存、检测、复测通过；重复节点 `err.routeSameNode`、缺节点 `err.routeNodeMissing`、跨来源 `err.routeOrigin`、嵌套 `err.routeNested`、未支持协议 `err.routeUnsupported`；存储层再挡一遍（`CHECK (entry_node_id != exit_node_id)`、`check_hop_ids`），Tauri 层校验同节点与字段 |
| N09 | 后端通过；原生浏览器待验证 | 整线检测、旧诊断入口（`proxies.diagnose` 遇占位）与启动计划都来自 `routes::plan`；两端日志核对顺序（入口只见 `CONNECT localhost:<出口端口>`、出口只见目标）与认证归属（各自 `auth=ok`，错误口令只在对应一端出现 `auth=bad`）；报告与检测历史不含口令、主机与端口。未启动真实内核访问测试服务 |
| N10 | 通过 | 入口不可达（`entry_connect`）、入口认证（`entry_tunnel/entryAuth`，出口零请求）、出口认证（`exit_tunnel/exitAuth`）、证书异常（入口不受信任、出口名称不符，登录都没有发出）、超时（出口收下 CONNECT 后沉默）、入口拒绝连到出口、检测服务 503（`verify/checkerUnavailable` → 验证未完成）、出口到不了检测服务（`checkerUnreachable` → 验证未完成）；后续阶段 `not_run`；浏览器侧 502，目标服务零访问 |
| N11 | 通过（撤权不适用） | 节点口令变化 → `config_rev` 加一 → `err.routeStale`，启动拒绝；复测通过后恢复。编辑线路出新版本、启动版本不变，未通过的版本不能发布，发布后下次启动采用；检测期间节点被改，通过不算数。运行快照：中继持有启动时构造的不可变计划，`network_run` 报告版本与代次。本机没有「撤销访问」事件，团队线路另立项 |
| N12 | 后端通过 | 复制（新旧程序）保留线路绑定；新建环境直接写占位、批量模板带占位按绑定规则核对；编辑改绑 `err.routeBindingLocked`；项目导出 `err.routeExport`、导入旧版本导出的占位 `err.routeImport`（写入前整体拒绝）；上传团队 `err.routeTeam`（Tauri）；团队启动带占位 `err.routeTeam`；删除线路节点 `err.routeNodeInUse`；回收站恢复后仍是线路绑定；自动化、本地 API、助手都经同一个 `profile.launch`，同样受计划校验。扩展安装取代理地址时遇占位报不支持的协议并跳过（见待办） |
| N13 | 通过 | 三种组合见 §8；开关关闭时绑定可见（`profiles.list` 的 `network`、`routes.list`），启动 / 检测 / 绑定到线路返回 `err.routeExperimentOff`，改回单节点不受开关限制；没有任何路径把线路改成一跳或直连。异常退出：解锁行只存在于未提交事务，启动迁移时再清一次 |
| N14 | 通过 | 测试结束后两端代理上的活动连接归零，中继端口关闭（`two_hops_carry_a_tunnel…`、端到端测试末尾）；检测的连接建立后即关闭；`Via` / `Loopback` 照旧在 Drop 时停止中继。休眠恢复未测 |

## 8. 新旧组合验证

用隔离数据完成，未触及真实数据目录、Claude-2 / Claude-New 与真实代理。真实二进制每次启动都会读取钥匙串（`Vault::prime`），本机无人值守时授权框会挂住所有读写，因此三种组合都用两边**测试构建**的同一份 dispatch 代码完成（测试构建的密钥固定在内存里，其余代码路径与发行版相同）。

1. **夹具**：`XB_R9_FIXTURE=/tmp/xb-r9-fixture cargo test -p xiumbrowser-agent compat_fixture_for_older_builds -- --ignored`，写出已验证的线路、线路环境、单节点环境、直连环境。
2. **旧程序直接打开新数据（C1–C9、C11）**：`git worktree add --detach /tmp/xb-r9-old f8daee0`，在其中临时加一个测试文件（未提交），用旧 `Agent::new()` 打开夹具副本（`/tmp/xb-r9-home`，`XIUMBROWSER_CORE=/usr/bin/true` 只为越过内核查找），逐项调用 dispatch：

   | 用例 | 旧程序结果 |
   | --- | --- |
   | C1 列表 | 正常；线路环境 `proxy_id = xbroute-…`、`kind = xbroute`、`allow_no_proxy = false`；代理列表多出一行「线路：办公网关 / 联调实验室（需新版本 / requires a newer XiumBrowser）」 |
   | C2 启动线路环境 | `unsupported proxy scheme "xbroute"`，在建中继之前拒绝 |
   | C3 原样保存 | 成功，绑定不变 |
   | C4 改选别的节点 / 清空并允许无代理 | 都被触发器拒绝（`XiumBrowser route binding: …`） |
   | C5 复制 | 副本 `proxy_id` 为同一占位，`allow_no_proxy = false` |
   | C6 删除占位、删除线路出口节点、把占位改成 http | 都被触发器拒绝 |
   | C7 改入口节点地址 | 成功（节点本身可编辑） |
   | C9 删除再恢复副本 | 恢复后仍指向占位 |
   | C8 导出（不含数据）再导入 | 旧程序导入成一个新 ID 的 `xbroute` 节点，启动同样报不支持的协议 |
   | C11 `routes.list`、`profiles.bindNetwork` | `unknown method`（新壳映射为 `err.routesUnsupported`，见 `route_command_tests`） |

   随后 `XB_R9_FIXTURE=/tmp/xb-r9-fixture XB_R9_AFTER=/tmp/xb-r9-home cargo test -p xiumbrowser-agent compat_after_an_older_build -- --ignored` 用新 Agent 复核旧程序留下的数据：两个线路环境（原件与副本）仍在线路上，单节点与直连环境不变；入口地址被改 → 线路 `stale`、启动 `err.routeStale`；旧程序导入的副本启动 `err.routeMissing`。
3. **旧壳 + 新 Agent（C10）**：`an_older_shell_cannot_turn_a_route_into_no_proxy` 按 `f8daee0` 桌面端发出的形状重放：ProfileDialog 保存（原样 / 改选 / 清空并允许无代理）、`profiles.clone`、`proxies.delete`、`proxies.upsert` 改占位、环境行检测（`url` 为空 + `id`）与表单检测（带占位 URL）、`profile.launch`、团队内联启动、回收站。结果：绑定始终不变，启动在开关关闭时 `err.routeExperimentOff`，团队 `err.routeTeam`。
4. **新壳 + 旧 Agent（C11）**：旧 Agent 对线路方法回 `unknown method`；新壳的 `route_error` 映射为 `err.routesUnsupported`；已有线路环境的启动在旧 Agent 上同 C2。壳检测到版本不同会在没有打开的环境时重启 Agent（`agent.rs retire_other_version`），这个组合只在有环境打开时持续存在。

临时工作树、夹具与数据目录在验证后删除。

## 9. 其他验证

- `cargo test -p xiumbrowser-agent`：384 通过、1 失败、7 忽略。失败项 `relay::tests::a_listed_private_address_is_dialled_from_this_machine` 为已知的环境问题，与本次无关。
- `cargo test -p xiumbrowser-desktop`：66 通过、1 失败（已知的 `automations::tests::the_shipped_packages_run_on_this_build`）；新增 `route_command_tests` 4 项。构建需要 `desktop/src-tauri/binaries/` 下的侧车文件，测试时临时放了一份，已删除。
- 中间提交 `40897c9`、`fc53854` 单独 `cargo check --tests` 通过，各批可独立回退。
- `npm test`：78 通过；`tsc --noEmit -p .`：通过（借用主检出的 `node_modules`，验证后移除链接）。
- 未运行 `tauri dev`，未启动真实内核；界面没有改动。

## 10. 保守决定

- **启动版本最近一次检测未完成也视为未验证。** 用户主动检测时检测服务不可用，会让当前启动版本暂时不能启动，直到再次通过。宁可多一次复测，也不在无法确认的状态下启动。
- 旧程序原样保存节点也会让配置代次加一（口令每次重新加密），引用它的线路需要重新验证。
- 删除线路：仍有未删除的环境绑定或正在运行时拒绝；只剩回收站里的环境时允许删除，占位节点保留，恢复的环境保持阻断。
- 线路节点的软删除没有放行开关，新旧程序都要先把节点从线路的当前版本与待发布版本里换掉。
- 线路环境的导出、导入、上传团队一律拒绝；团队环境不支持线路。
- 更新（2026-12-22）：项目导出改为携带线路。导出文件新增 `routes`（名称、入口 / 出口节点、检测地址），两跳节点随代理一起导出，占位节点仍留在代理列表里，旧版本导入时照旧以 `err.routeImport` 整体拒绝。导入时用新节点重建线路并改写绑定，新线路为待验证，在新机器上检测通过一次即成为启动版本（`transfer.rs`，`routes_e2e.rs` N12）。`err.routeExport` 改为只在绑定的线路已删除时出现；`err.routeImport` 只拒绝缺线路或缺节点的文件。上传团队仍拒绝（`err.routeTeam`）。
- 新建环境直接引用占位（含批量模板）按「首次绑定」处理，要求开关打开且线路已验证；复制已有线路环境不需要（保留原约束，启动时再校验）。
- 首版不提供交换入口 / 出口的单独操作：交换就是保存一个新版本，需要重新验证并发布。

## 11. 待办与未验证

- 线路页、R6 节点列表对占位的过滤、环境页的网络选择器、错误码与阶段代码的 18 种语言文案（`api.ts` 只有类型与调用入口）。
- 原生证据：真实内核经线路访问测试服务（N09 的第三项）、休眠恢复（N14）、Windows。
- 扩展安装（`extensions.install` 经环境代理下载）遇线路环境时报不支持的协议并跳过，尚未改为经线路计划下载。
- 旧程序导出再导入产生的「游离占位」在新 Agent 的 `network` 里显示为 `single`（启动拒绝 `err.routeMissing`），界面需要按 `proxy.kind` 标出。
- 运行中会话对每个新连接不再复核线路是否仍有效（文档 §3.3 的「每次创建新连接时校验」）；首版依赖不可变的运行快照，线路删除对运行中的会话拒绝。若以后需要「撤权立即生效」，可在中继里加一个可吊销标志。
- 团队线路、更多协议组合（http / socks5 作为某一跳）、证书策略字段：另立项，组合需各自单独验证后再加入能力清单。
- 检测记录按线路保留最近 50 次，保留期未经评审（文档 §2「持久化诊断需独立评审保留期与脱敏」）；记录只含阶段、代码、耗时与结果。

## 回退

按提交逆序 `git revert`。存储改动是增量的（新表、新列、触发器），回退代码后旧代码照常读写；若要连触发器一起移除，需要在没有线路绑定的库上手动 `DROP TRIGGER xb_*`。已有线路绑定的数据在回退后的程序里表现同 §8 的旧程序：启动明确拒绝，绑定不被改写。

## 12. 界面（线路页）

基线 `171c2c6`（`refactor/ui-workspace`，含 R1–R4、R6–R9 后端）· 2026-12-17 · 本节只做界面，后端未改动。

### 12.1 改动边界

| 范围 | 文件 |
| --- | --- |
| 桌面壳 | `agent.rs` / `commands.rs`：`LocalProfile`、`UiProfile` 原样转发 agent 的 `network` / `network_run`（此前壳把它们丢掉了，界面无法识别线路环境） |
| 纯逻辑 | `routes/routeModel.ts`（能力、候选与原因、草稿校验、状态、发布 / 绑定闸、分段与归因、历史、环境启动闸）、`routes/routeStore.ts`（模块级线路目录、进行中检测、跳转意图）；`api.ts` 末尾用接口合并给 `Profile` 补两个字段；`profileActions.ts` 的 `ActionContext.routeGate` 与 5 个线路原因 |
| 页面 | `components/routes/`：`ProxyTabs`、`RoutesTab`、`RouteEditor`、`RouteCheckResult`、`RouteInspector`、`RouteBindDialog`、`RouteNetwork`、`NodeRoutes`；`styles/routes.css` |
| 接入点（小改） | `Proxies.tsx`（页签与线路页签的早返回）、`useProxyAssets.ts`（节点列表不含线路占位）、`ProxyInspector.tsx`（引用该节点的线路）、`ProfileTable.tsx`（网络列、行菜单对线路环境隐藏单节点操作、启动闸）、`workspace/Inspector.tsx`（网络段）、`workspace/ProxyAssign.tsx`（候选去掉占位、线路分组、线路环境改绑走 `bind_profile_network`）、`App.tsx`（启动闸、去修复 / 在代理页查看跳线路；1068 → 1074 行） |
| 文案 | 161 个键 × 18 种语言（20 个错误码、6 个阶段、17 个失败代码、界面文案） |
| 模拟层 | `dev/tauriMockR9.ts`：`&r9`、`&r9off`、`&r9old`、`&r9checkMs`，默认场景不变 |
| 测试 | `tests/routes.test.ts` 16 项 |

未改动 `ProfileDialog.tsx`、`BulkProfiles.tsx`、`CsvImport.tsx`、`Logins.tsx`、`ProfileExtensions.tsx` 与活动中心批次（R5 并行）。

### 12.2 验收（vite + `?mock`，1280×800，简中深色；脚本在仓库外 `/tmp/xb-tools-node/`，截图在 `/tmp/xb-r9ui/shots/`）

| 编号 | 界面结果 | 证据 |
| --- | --- | --- |
| N08 | 通过。选择器只列本机节点，可用（HTTPS）在前；SOCKS5 / HTTP / Mihomo 写「线路不支持该协议」、线路占位写「线路不能嵌套线路」、停用、口令无法打开都列出且不可选。同节点与同地址（大小写不同）在提交前写「入口与出口必须是两个不同的节点，且地址不同」；保存时节点已被删除，后端 `err.routeNodeMissing` 显示为「线路使用的节点已删除…」；团队来源进入线路页签写「线路只保存在本机，团队节点不能组成线路」。合法线路可保存（待验证）、检测、复测。键盘可完成新建：Tab 到「新建线路」→ 输入名称 → 方向键选入口 / 出口 → Tab 到「保存线路」Enter → Esc 关闭；页签左右方向键切换 | `n08-routes-list`、`n08-entry-options`、`n08-dup-address`、`n08-node-missing`、`n08-swapped`、`n08-keyboard-saved`、`smoke-routes` |
| N09 | 界面部分通过：检测前写明「检测路径：入口 → 出口 → 检测服务，检测服务只能看到出口地址」，结果只显示后端返回的阶段，缺的阶段写「未执行」。原生浏览器经线路访问未测（同后端待办） | `n10-*` |
| N10 | 通过（模拟层 + 原生入口不可达）。出口认证失败：「第 5 步需要处理 · 测试出口认证失败 · 编辑节点」，第 6 步「未执行」；入口不可达：第 1 步、其后全部未执行；检测服务不可用：「验证未完成 · 检测服务没有应答」，不归咎出口；检测通过：端到端耗时与出口国家 / IP；耗时注明「各步耗时分段测得」；检测期间节点被改，写「本次结果不算数」 | `n10-exit-auth`、`n10-entry-unreachable`、`n10-incomplete`、`n10-office-v2-passed`、`n10-checking` |
| N11 | 通过（撤权不适用）。线路检查器：两节点别名与协议、启动版本与验证时间、新版本状态、「关联 6 个环境，其中 2 个正在运行」、运行中环境「运行中使用版本 1」；发布版本 2 后运行中会话仍写版本 1，并提示「2 个运行中的会话使用旧版本，关闭前保持不变」；编辑已绑定线路的节点时预览影响；未通过验证的线路「绑定到环境…」禁用并写原因，通过的逐个经 `bind_profile_network` 绑定并列出失败项；环境行网络列写线路名与「已验证 · 入口 → 出口」，节点改动的线路写「线路中的节点有变动，请重新检测线路」，行状态「需要处理 · 去修复」，点去修复打开同一条线路的检查器 | `n11-inspector-office`、`n11-office-published`、`n11-bind-dialog`、`n11-bound`、`n11-profiles-rows`、`n11-fix-to-route` |
| N13（界面侧） | 通过。实验关闭：线路页签仍在（有线路时），横幅写开关名与「只读、启动被阻断」，没有新建 / 编辑 / 检测 / 绑定 / 删除入口；环境行写「线路实验已关闭，启动被阻断」并「去修复」。旧 Agent：没有线路页签，线路环境写「当前运行的本机服务不支持线路」 | `n13-off-routes`、`n13-off-inspector`、`n13-off-profiles`、`n13-old-agent` |

另：英文窄窗口（900 宽）下检查器为覆盖式（`en-narrow-inspector`）。凭据与节点内容不上屏：线路界面只显示别名与协议；已保存的自定义检测地址不回传、不显示，填写时只显示主机名。

### 12.3 原生检查

`tauri dev`（`devUrl` 指向 5301），`HOME=/tmp/xb-r9ui-home`、`XIUMBROWSER_HOME=/tmp/xb-r9ui-home/data`、`XIUMBROWSER_EXPERIMENT_ROUTES=1`，构建目录 `/tmp/xb-r9ui-target`。经隔离 Agent 的套接字写入 4 个虚构节点（入口指向 `127.0.0.1:9`，出口为 `*.example.test`）与 2 个环境，然后在界面里：

- 代理页出现「节点 4 / 线路 0」，线路页签空状态（`native-2-proxies`、`native-3-routes-empty`）；
- 新建线路：选择器把 SOCKS 列为不可用并写原因（`native-5-entry-options`）；「保存并检测」后真实整线检测返回第 1 步入口无法连接、其余未执行（`native-6-check-entry-unreachable`）；
- 线路检查器读到真实的 `route_checks` 历史，绑定按钮禁用并写「还没有通过验证的版本」（`native-7-inspector`）；
- 同一 Agent 上直接调用：同节点 `err.routeSameNode`、https → socks5 `err.routeUnsupported`、缺节点 `err.routeNodeMissing`、团队来源 `err.routeOrigin`、嵌套 `err.routeNested`、绑定未验证线路 `err.routeUnverified`，均有对应文案。

截图在 `/tmp/xb-r9ui/native/`。未取得能通过验证的真实 HTTPS 双跳（测试 CA 只在 Rust 测试里受信任），因此原生没有验证「通过 → 发布 → 绑定 → 启动」这一段，只在模拟层验证。期间没有出现钥匙串授权框（节点未设口令）。结束后已退出本次启动的 `tauri dev`、桌面壳与 `xiumbrowser-agent serve`，删除其套接字与临时侧车文件，释放 `/tmp/xb-app.lock`；未接触真实数据目录、Claude-2 / Claude-New 与真实代理。

### 12.4 测试

`npm test`：142 通过（新增 `routes.test.ts` 16 项）；`tsc --noEmit -p .` 通过；`cargo build -p xiumbrowser-desktop` 通过（只有原有警告）。

### 12.5 保守决定

- 后端只接受已保存版本的检测，编辑器在有未保存改动时把按钮写成「保存并检测整条线路」，先存为待验证版本再检测，不偷偷保存。
- 已保存的自定义检测地址后端不回传：编辑时要保留必须重新填写，留空并保持「自定义」会拦下，改选默认会产生新版本。
- 停用的节点在界面上也不能选作一跳（后端没有这条拒绝，按 R6「停用 = 禁止新绑定」处理）。
- 启动闸只在线路目录读到之后判断；读到之前不提前阻断，以 agent 的启动拒绝为准。后端线路 `state = stale` 也覆盖「启动版本复测未完成 / 未通过」，界面只在节点代次改动时写「节点有变动」，其余写「尚未通过验证」。
- 线路环境的单节点操作（编辑代理、检测、轮换）从行菜单隐藏；改回单节点走批量栏的代理菜单（`bind_profile_network`）。
- 「检测中可以关闭检查器」用模块级目录实现（结果回到目录，再打开接着显示）；没有接入活动中心批次（R5 正在改）。

### 12.6 待办

- 活动中心接入整线检测（等 R5 的批次改动合入后再加）。
- 环境编辑器（`ProfileDialog.tsx`）的网络选择器「单节点 / 线路」分组：本轮按约定没有改；当前编辑器仍会把线路占位当作一个代理列出，改选会被后端拒绝（`err.routeBindingLocked`，已有文案指向批量栏与线路详情）。建议 R5 合入后：选择器过滤 `isRoutePlaceholder`，线路分组的值走 `routesApi.bindProfile`。
- 原生「通过 → 发布 → 绑定 → 启动」与真实内核经线路访问（N09 第三项）。
- 线路改名后环境行显示要等下一次目录刷新（环境列表刷新时超过 10 秒重读）。


## 13. Mihomo 前置节点与 HTTP、SOCKS5 出口（2026-12-17）

本节更新前文的能力清单、实验开关和入口说明。支持的本机组合为 `mihomo → http`、`mihomo → socks5`、`https → https`。

1. 在「代理 → 节点」中保存 Mihomo 订阅或分享链接中的节点，再保存独立的 HTTP 或 SOCKS5 出口。
2. 进入「代理 → 链式代理」，切到本机，打开「启用链式代理」。开关默认关闭，状态保存在本机数据目录的 `routes.enabled` 标记文件。显式设置 `XIUMBROWSER_EXPERIMENT_ROUTES` 时由环境变量控制，`1` 开启，其他值关闭。
3. 新建链式代理，选择前置节点和出口节点，保存并检测整条线路。首次通过的版本自动生效，后续修订需要验证并发布。新建本机环境可直接选择已验证线路；已有环境从线路详情绑定，下一次启动时生效。

Agent 复用同一入口的 Mihomo 进程（固定版本 v1.19.35）。本机 SOCKS5 只向前置节点请求连接出口，Agent 在同一连接里执行 HTTP CONNECT 或 SOCKS5 握手，把目标域名交给出口。保留对导入配置中 `dialer-proxy` 的过滤，出口口令留在 Agent 的连接计划内。HTTP 和 SOCKS5 的出口认证在两跳之间为明文，须信任前置节点及其到出口的网络。两个 TLS 阶段只记录 Agent 自己执行的代理 TLS 握手；由 Mihomo 管理的节点传输层由内核处理。

独立测试使用隔离数据目录、内存 SQLite 和真实 Mihomo，验证 VMess 经两类出口查询 IP、绑定、启动计划、停用与改配置后的拒绝。桌面界面使用模拟数据验证。测试凭据不随仓库保存。

### 13.1 macOS ARM64 验证包（2026-12-17）

- 从签名 DMG 只读挂载的应用中启动 Agent，使用独立数据目录与套接字、已校验的 Mihomo v1.19.35 缓存以及本机 Chromium 158.0.8127.89。通过 IPC 导入 VMess，分别创建 SOCKS5 和 HTTP 出口线路。首次下载和桌面窗口的原生点击路径未覆盖。
- 两条线路均通过 IPinfo 检测。一个环境在新建时选择线路，另一个通过 `profiles.bindNetwork` 绑定；同时启动两个无头 Chromium 环境，核对 `network_run` 后分别访问 ipify，页面报告的 IP 均与各自出口及 IPinfo 一致。关闭开关后启动请求返回 `err.routeExperimentOff`。
- 首版验证包：关闭两个环境后立即退出 Agent，观察到一个测试 Mihomo 子进程仍存活。已核对可执行文件路径并手动回收。修复与复测见 §13.2。

### 13.2 共享 Mihomo 的回收与退出复测（2026-12-17）

旧版在中继收到半截 HTTP 请求、代理检测等待上游握手两种情况下均复现残留。独立的客户端任务会继续持有共享节点，Agent 直接退出又跳过了析构。现在每个中继用 `JoinSet` 管理连接，环境启动阶段由临时守卫负责清理，关闭时取消并等待中继监听任务结束。Agent 在写回退出应答后通知主循环返回，由 Tokio 释放在途任务。空闲判定也计入正在启动的环境。

从只读挂载的 `XiumBrowser_0.2.0_chain_fix_aarch64.dmg` 启动 Agent，沿用 §13.1 的隔离配置。应用与镜像通过 Developer ID 签名校验，镜像完整性校验通过，未做 Apple 公证。

- 五组双环境实测：正常退出、保留半截请求后立即退出、最后一个环境关闭后保持 Agent 运行、提前请求 `when_idle` 等待退出、空闲时请求 `when_idle`。每组两个 Chromium 环境共用一个 VMess 入口进程，IPinfo 与 ipify 均确认各自的 SOCKS5、HTTP 出口。关闭第一个环境后另一个中继和共享内核继续运行；保持 Agent 运行时，最后一个环境关闭即释放内核。
- 两组检测中退出实测：本地模拟上游收取 SOCKS5 握手后暂停响应，分别调用普通退出与 `when_idle`。两组均正常退出并移除 IPC 套接字。
- 七组均正常退出，测试 Mihomo 进程、相关监听端口和运行目录残留数均为零，未触发脚本兜底清理。
- 针对性回归 19 项通过、2 项忽略；单独执行 `mihomo_live`，六种协议通过。扩展回归 97 项通过、2 项失败、3 项忽略。`a_listed_private_address_is_dialled_from_this_machine` 和 `with_no_proxy_a_public_name_with_a_private_answer_is_refused` 在修复前后的测试程序中均出现相同的局域网监听计数差异（预期 1，实际 0）。
