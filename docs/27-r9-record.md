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
