# 数据模型与迁移演进

主控与 Agent 维护各自独立的 SQLite 数据库，启动时启用外键并按三位编号顺序执行迁移，使用 `PRAGMA user_version` 记录版本。当前基线为 **主控 `030`**（[migrations/controller](../../migrations/controller)）与 **Agent `006`**（[migrations/agent](../../migrations/agent)）。已发布迁移严格只追加，不改写或删除历史 SQL。

## 1. 权益、周期与使用量

```mermaid
erDiagram
    members ||--o{ seats : owns
    members ||--o| member_meta : meta
    members ||--o| member_links : links
    seats ||--o| seat_meta : meta
    seats ||--o{ terms : opens
    terms ||--o{ usage_periods : bills
    usage_periods ||--o{ quota_changes : logs
    seats ||--o{ assignments : history
    seats ||--o| pending_assignments : pending
    assignments ||--o{ usage_snapshots : reports
```

| 核心表 | 说明与约束 |
| --- | --- |
| `members` / `member_meta` / `member_links` | 车友稳定文本 ID（允许重名）、备注信息、独立的订阅令牌与查询令牌及最近拉取时间 |
| `seats` / `seat_meta` | 活跃车位在 `(member_id, group_id)` 上唯一；保存默认月额度、IP 上限、手动暂停、IP 封禁截止时间（`ip_block_until`）与自定义月重置日（`reset_day`） |
| `terms` | 车位开通期，以 `(seat_id, opened_at)` 标识；正常续费延长 `expires_at` 并保留当期账本，过期重开创建新开通期 |
| `usage_periods` / `quota_changes` | 月账本与当期调额日志；保存周期额度、累计上下行与跨期结转欠量 `carried_bytes`；支持按开通日或自定义 `reset_day`（UTC+8 零点，短月取月末）划分 |
| `assignments` / `pending_assignments` | 分配与待生效申请；部分唯一索引保证每个车位最多一个未结束的主分配，备用线路仅作候选隐藏保存，不提前建客户端 |
| `usage_snapshots` / `usage_reviews` / `usage_settlements` | 分配级累计水位、计数回退/冲突拒收证据与人工异常补账记录 |

所有时间字段均为 Unix 毫秒，流量均为非负原始字节。`remainingBytes = max(0, quotaBytes - uploadBytes - downloadBytes - carriedBytes)`。

## 2. 节点、身份、配置与任务

```mermaid
erDiagram
    nodes ||--o| node_meta : meta
    nodes ||--o| node_certificates : cert
    nodes ||--o| managed_nodes : managed
    nodes ||--o{ routes : hosts
    routes ||--o| route_endpoints : endpoint
    nodes ||--o{ node_releases : config_releases
    nodes ||--o{ node_core_jobs : core_jobs
    outbounds ||--o{ routing_rules : target
    managed_exits ||--o| outbounds : syncs
```

| 核心表 | 说明与约束 |
| --- | --- |
| `nodes` / `node_meta` / `node_certificates` | 节点协议版本、能力集合、地区与角色（`edge`/`exit`/`both`）。`022` 起 `node_meta.region_manual` 标记手动锁定，升级时锁定已有非空地区；`020` 起证书 CN 独立存放在 `node_certificates`，支持面板改名不中断既有 mTLS 连接 |
| `managed_nodes` / `enrollment_*` | 托管节点状态、远程 CA 与一次性安装邀请及证书绑定 |
| `routes` / `route_endpoints` | 节点上的入站标签与组别归属；端点表记录订阅 host/port/TLS/Reality/XHTTP/Flow 参数及入站同步版本与状态 |
| `node_releases` / `node_port_errors` | 单调递增的配置发布历史（完整 JSON、入站同步、路由快照）与端口冲突预检回执 |
| `managed_exits` / `outbounds` / `outbound_meta` / `routing_rules` / `node_routing_status` | 托管落地、全局出口与有序分流规则定义，以及各节点最近上报的路由探测状态 |
| `node_core_status` / `node_core_jobs` | 节点周期上报的 Xray 核心/GeoData 状态与运维任务队列（重启、升级、更新数据、抓取配置/日志） |
| `owner` / `owner_meta` / `sessions` / `subscription_templates` / `audit_events` / `imports` | 机主账号、密码哈希、可选 TOTP 状态、单会话、自定义 Mihomo 模板、操作审计与离线四库暂存表 |

## 3. 删除、退役、换绑与历史保留

为兼顾日常删改与长期账务可追溯，`017`～`020` 引入退役快照与活动视图：

- **`deleted_nodes`**：记录已移除的节点 ID 与证书身份，阻止旧节点自动重连，直至机主显式重新登记。
- **`retired_routes` / `active_routes` / `retired_delivery` / `delivery_routes`**：删除服务器或变更线路归属时，当前线路转入退役表并解除主备绑定，历史分配与账期仍可完整关联来源线路。
- **`retired_seats` / `active_seats`**：删除车友或车位时，车位解除当前车友归属并进入退役表，保留全部 `terms`、`usage_periods`、`quota_changes` 和 `usage_snapshots`，释放活跃唯一约束。
- **车位与线路换绑**：`PATCH /seats/{id}` 保留原车位 ID、期限与账本，自动结束旧授权并排队撤权；`PATCH /routes/{id}` 仅改组时保留端点，变更服务器或入站标签时生成新线路并退役旧线路。

## 4. 关键迁移里程碑

| 主控迁移 | 核心变化 |
| --- | --- |
| `001`～`003` | 节点注册、核心车位/周期/分配模型、待确认分配与调额记录 |
| `004`～`007` | 托管同步与水位、订阅令牌与配置发布、手动迁移与跨期结转、远程自动接入 |
| `008`～`010` | 端点传输参数、入站同步与发布记录、机主账号与 TOTP（`migrations/controller/schema.go` 兼容历史上已发布的两种 `008` 结构） |
| `011`～`012` | 发布端口冲突错误记录、离线四库导入暂存、审计与异常结算 |
| `013`～`015` | 全局出口与有序路由、`core-v1` 核心管理、默认安全路由演进 |
| `016`～`020` | 正式管理台元数据/落地/模板/可选 TOTP、删除节点封禁、退役线路、退役车位、证书身份解耦与换绑历史 |
| `021` | `inbound_removers`、`inbound_removals` 及 `reserve_removing_tag` 触发器（删除/换绑自动清理原 Xray 入站并在待删除期间保留标签） |
| `022` | `node_meta.region_manual` 手动锁定标记（升级时自动锁定已有非空白手填地区，区分自动 Geo 上报与人工覆盖） |
| `023` | `node_carrier_routes` 按节点保存三网回程最新分类、探测时间与手动请求时间，随节点改名迁移、删除级联清理 |

Rust Agent 编译时嵌入 [Agent 数据库迁移](../../migrations/agent)（`001`～`006`），各版本依次记录本机策略、计量周期与来源窗口、历史绑定摘要、托管客户端 UUID 与已应用版本、配置发布状态以及托管路由快照与状态。
