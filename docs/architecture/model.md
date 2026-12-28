# 数据模型与迁移演进

主控与 Agent 维护各自独立的 SQLite 数据库，启动时启用外键并按三位编号顺序执行迁移，以 `PRAGMA user_version` 记录版本。当前基线为 **主控 `033`**（[migrations/controller](../../migrations/controller)）与 **Agent `009`**（[migrations/agent](../../migrations/agent)）。已发布迁移严格只追加，禁止改写或删除历史 SQL。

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
| `members` / `member_meta` / `member_links` | 车友稳定文本 ID（允许重名）、备注、独立订阅令牌与查询令牌及最近拉取时间 |
| `seats` / `seat_meta` | 活跃车位支持同一车友在同一分组下持有多个独立车位（按 `seats_by_member_group` 索引）；保存默认月额度（`0` 表示不限流量）、IP 上限、手动暂停、`ip_block_until` 与自定义 `reset_day` |
| `terms` | 车位开通期，以 `(seat_id, opened_at)` 标识；`expires_at = 0` 表示永不过期；正常续费延长 `expires_at` 并保留当期账本，过期重开创建新开通期 |
| `usage_periods` / `quota_changes` | 月账本与当期调额日志；保存周期额度（`0` 为不限）、累计上下行与跨期结转欠量 `carried`；按开通日或自定义 `reset_day`（UTC+8 零点，短月取月末）划分 |
| `assignments` / `pending_assignments` | 分配与待生效申请；部分唯一索引保证每个车位最多一个未结束主分配，备用线路仅作候选隐藏保存，不提前建客户端 |
| `usage_watermarks` / `usage_anomalies` / `usage_settlements` | 分配级累计水位、计数回退/冲突拒收证据与人工异常补账记录（仅存在 `usage_anomalies` 时进入待核对） |

所有时间字段均为 Unix 毫秒，流量均为非负原始字节。限量周期下 `remainingBytes = max(0, quotaBytes - uploadBytes - downloadBytes - carried)`；不限流量周期（`quotaBytes = 0`）仍照常累计上下行，不触发耗尽限制。

## 2. 节点、身份、配置与任务

```mermaid
erDiagram
    nodes ||--o| node_meta : meta
    nodes ||--o| node_certificates : cert
    nodes ||--o| managed_nodes : managed
    nodes ||--o{ routes : hosts
    routes ||--o| endpoints : endpoint
    nodes ||--o{ releases : config_releases
    nodes ||--o{ node_core_jobs : core_jobs
    outbounds ||--o{ routing_rules : target
    managed_exits ||--o| outbounds : syncs
```

| 核心表 | 说明与约束 |
| --- | --- |
| `nodes` / `node_meta` / `node_certificates` / `node_ips` | 节点协议版本、Agent 版本、能力声明表（`*_publishers`）、地区与锁定标记（`region_manual`）、角色（`edge`/`exit`/`both`）、证书 CN 与公网/本地 IP 列表 |
| `managed_nodes` / `enrollment_*` | 托管节点就绪状态、远程 CA、一次性安装邀请与证书绑定 |
| `routes` / `endpoints` / `inbound_edits` / `inbound_removals` | 节点入站标签与组别；端点表保存多协议（VLESS/VMess/Trojan/Shadowsocks/Hysteria 2）、传输、TLS 证书模式、VLESS 加密及发布/待删状态 |
| `releases` / `release_errors` / `exit_edits` / `node_exit_status` | 单调递增配置发布记录（完整 JSON、入站编辑/删除、托管落地、路由快照）与端口冲突回执 |
| `managed_exits` / `outbounds` / `outbound_meta` / `routing_rules` / `node_routing_status` | 托管落地（多 IP 绑定与白名单策略）、全局出口、有序分流规则及节点路由探测状态 |
| `node_firewall_status` / `node_firewall_takeovers` / `node_sni_probes` / `node_carrier_routes` | UFW 防火墙状态与接管授权、Reality SNI 候选筛选缓存、三网回程探测结果 |
| `node_core_status` / `node_core_jobs` / `node_agent_updates` | Xray 核心/GeoData 状态与任务队列、Agent 自更新状态与重试记录 |
| `owner` / `owner_meta` / `sessions` / `controller_settings` / `public_settings` / `subscription_templates` / `audit_events` / `imports` | 机主账号与可选 TOTP、单会话、系统/备份/更新配置、公开源设置、Mihomo 模板、审计与离线导入暂存 |

## 3. 删除、退役、换绑与历史保留

- **`deleted_nodes`**：记录已移除的节点 ID 与证书 CN，阻止旧节点自动重连，直至显式重新登记。
- **`retired_routes` / `active_routes` / `retired_delivery` / `delivery_routes`**：移除服务器或换绑线路时将旧线路转入退役表并解除主备绑定，历史分配与账期仍保留完整关联。
- **`retired_seats` / `active_seats`**：删除车友或车位时将车位转入退役表，完整保留 `terms`、`usage_periods`、`quota_changes` 与水位记录并释放活跃唯一约束。
- **换绑保留历史**：`PATCH /seats/{id}` 保留原车位 ID、期限与账本并排队撤权；`PATCH /routes/{id}` 仅改组时保留端点，变更服务器或入站标签时生成新线路并退役旧线路。

## 4. 关键迁移里程碑

| 主控迁移 | 核心变化 |
| --- | --- |
| `001`～`007` | 节点注册、车位/周期/分配核心模型、托管同步水位、订阅令牌、手动迁移结转与远程自动接入 |
| `008`～`010` | 端点传输参数、入站同步与发布记录、机主账号与 TOTP（`migrations/controller/schema.go` 内置兼容历史上两种已发布 `008` 分叉结构） |
| `011`～`015` | 端口冲突错误记录、离线四库暂存、审计与异常结算、全局出口与有序路由、`core-v1` 核心管理与默认安全路由 |
| `016`～`020` | 正式管理台元数据/落地/模板/可选 TOTP、删除节点封禁、退役线路与车位、证书身份解耦 |
| `021`～`023` | 托管入站删除（`inbound_removals` 与保留标签触发器）、地区手动锁定（`region_manual`）、三网回程结果表（`node_carrier_routes`） |
| `024`～`027` | Agent 版本与自更新队列、`telemetry-v1` 与系统配置表、UFW 状态与接管授权、Reality SNI 筛选缓存、可编辑公开源表（`public_settings`） |
| `028`～`030` | 多 IP 上报（`node_ips`）、托管落地同步与白名单策略（`exit-v1` / `firewall-whitelist-v1`）；`inbound-v2` 多协议端点与 `unlimited-v1` 不限流量/无限期车位约束；`030` 清理无异常证据的历史 `review` 标记以实现常态无感续算 |
| `031`～`033` | 按线路优化待确认策略索引（`policies_pending_by_route`）；每节点可配置默认兜底出口（`node_meta.default_outbound`、删除出口回退 `block` 触发器）与默认出口能力表（`routing_default_outbound_publishers`）；`033` 移除 `seats` 的 `(member_id, group_id)` 唯一约束以支持同车友在同分组下一次性下放与管理多条独立线路车位 |

### Agent 迁移基线（`001`～`009`）

Rust Agent 编译时嵌入 [migrations/agent](../../migrations/agent)：`001`～`006` 依次记录本机策略、计量周期与来源窗口、历史绑定、托管客户端凭据与配置发布/路由状态；`007` 增加托管落地已应用状态（`managed_exits_state`）；`008` 增加多协议入站规格缓存（`inbound_specs`）并放宽 `grants` 表约束以支持不限流量（`quota = 0`、`override_bytes = -1`）与无限期（`expires = 0`）；`009` 为 `managed_routing` 增加 `prev_domain_strategy` 以协同双栈落地与默认兜底出口对 Xray `domainStrategy`（`IPOnDemand`）的切换与恢复。
