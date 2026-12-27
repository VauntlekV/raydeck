# 系统架构

主控运行在独立的 Linux 控制机上，单一 Go 进程承载管理 API（内嵌 React 管理台）、公开订阅/车友门户和节点 mTLS 通信，各入口独立注册路由与鉴权。每台线路机或落地机仅运行一个全静态 Rust Agent 托管本机原版 Xray，另有独立的 systemd 更新服务和离线运维工具负责权限隔离边界内的升级、备份与迁移。

```mermaid
flowchart TB
    Owner[机主 · SSH 隧道] --> Console[正式 React 管理台]
    Console --> Admin[管理 API :18080]
    User[车友] --> Public[订阅与车友门户 :18081]

    subgraph Controller[主控进程]
        Admin
        Public
        DB[(主控 SQLite 030)]
        Sync[节点 mTLS 与任务队列]
        Enroll[远程接入与续证]
        Monitor[探针只读代理]
        Updater[定时更新检查器]
        Admin --> DB
        Public --> DB
        Admin --> Sync
        Admin --> Enroll
        Admin --> Monitor
        Admin --> Updater
    end

    subgraph Line[线路 / 落地服务器]
        Agent[Raydeck Agent]
        Ledger[(Agent SQLite 008)]
        Xray[原版 Xray]
        Agent --> Ledger
        Agent --> Xray
    end

    Agent <-->|主动建连 · 协议 1.4| Sync
    Agent -.->|一次性安装与续期| Enroll
    Monitor --> Probe[极简探针]
    Updater -->|Unix Socket| UpdSvc[独立 systemd 更新服务]
    UpdSvc --> GH[GitHub Releases]
    GH -.->|安装脚本与压缩包| Agent
    Ops[raydeck-ops 离线工具] -.-> DB
    Ops -.-> Ledger
```

## 逻辑职责与代码映射

| 职责领域 | 实现路径 | 负责写入或协调的内容 |
| --- | --- | --- |
| 主控装配与更新代理 | `cmd/controller` | 路由装配、静态管理台嵌入、管理令牌轮换、Unix Socket 更新代理与每 15 分钟版本检查 |
| 管理接口与业务协调 | `internal/controller/admin` | 车友/车位/线路/落地/出口/分流/模板/核心任务/热备/审计/异常结算/探针代理/机主账号与 TOTP |
| 节点通信、配置与迁移 | `internal/controller/nodes` | 节点心跳与长轮询唤醒、策略/入站/完整 JSON/落地/路由/核心任务调度、手动迁移与撤权、改名与移除 |
| 远程接入与证书管理 | `internal/controller/enroll` | 独立 Agent CA、一次性安装邀请、mTLS 领证与 90 天证书自动续期 |
| 车位周期与权益计算 | `internal/controller/seats` | 开通期延长/重开、无限期/不限流量判定、月账本边界、自定义重置日与限制状态评估 |
| 订阅与车友门户渲染 | `internal/controller/subscriptions` | 多协议通用 URI 与 Mihomo YAML 渲染、宽屏车友门户（脱敏探针/拓扑/按需单节点导出） |
| 用量入账与异常观测 | `internal/controller/usage` | 分配级累计水位推进、差额记账、跨期结转与计数回退/冲突待核对标记 |
| 配置校验规则 | `internal/controller/configuration` | 完整 JSON 校验、重复键/静态用户/托管入站冲突检查 |
| 离线运维与导入 | `cmd/raydeck-ops` | 主控/Agent 一致性热备与校验恢复、3x-ui 只读暂存与冲突分析 |
| Go 协议与计费规则 | `internal/protocol` · `internal/shared/billing` | Protocol v1.4 消息类型/校验与 UTC+8 自然月周期算法 |
| Agent 启动与调度 | `agent/src/main.rs` | 参数解析、能力协商、长轮询、采样、耗尽即刻补报与定时任务调度 |
| 节点传输与网络感知 | `agent/src/transport.rs` · `geo.rs` · `netip.rs` | 领证续期、直连 mTLS / WebSocket 隧道、出口地区探测、公网/本地 IP 枚举 |
| 本机计量与 Xray 交互 | `agent/src/ledger.rs` · `xray.rs` · `wire.rs` | SQLite 迁移、策略/周期/不限额判定、本机 gRPC 核对与计数器采样 |
| 入站、配置与落地发布 | `agent/src/publish.rs` · `inbound.rs` · `inbound/certs.rs` · `exits.rs` · `ports.rs` | 原子发布调度、多协议入站合并与自签证书、托管落地合并、端口冲突预检 |
| 路由、防火墙与探测 | `agent/src/routing.rs` · `firewall.rs` · `firewall/policy.rs` · `sni.rs` · `trace.rs` | 路由合并与出口探测、UFW 托管与白名单对账、Reality SNI 筛选、三网回程探测 |
| 核心与自身升级 | `agent/src/core.rs` · `core/update.rs` · `self_update.rs` | Xray 核心/GeoData 管理任务与 Agent 自更新校验替换 |

跨模块写操作共享主控本地 SQLite 事务，网络调用一律置于事务外；主控与 Agent 禁止相互导入，禁止跨机读写 SQLite。

## 依赖与故障边界

- **主控离线自治**：主控持有期望状态，Agent 持有实际应用结果与原始计量。主控离线后，Agent 沿用本地已确认策略继续自然周期重置、流量计量、到期与限额处置，恢复连接后补报增量与待确认封禁。
- **身份与改名解耦**：`node_certificates` 将面板显示 ID 与客户端证书 CN 分离保存，面板改名不影响既有 mTLS 认证，卸载仍按原证书 CN 核验。
- **删除、退役与留账**：移除服务器、删除车友/车位/线路或换绑归属均通过退役快照保留历史账本与审计证据，自动解除主备绑定并排队撤权，不自动新建授权。
- **任务互斥与原子发布**：同一节点的完整配置、入站同步、落地同步与路由同步共享单调递增配置版本号，并与核心变更任务互斥，避免并发覆盖。
- **分级同步与可关探测**：策略采用 50 秒长轮询 + 事务即时唤醒；用量每 15 分钟仅报增量（耗尽即刻触发补报）；IP 封禁每 2 秒本地检查、仅变化时上报；核心状态每 120 秒上报；协商 `telemetry-v1` 后默认每 30 秒探测自定义出口、每 24 小时探测三网回程（两项均可关闭）。
- **权限与故障隔离**：主控通过 Unix Socket 委托独立 `raydeck-update@.service` 执行 SHA-256 校验更新与失败回滚；外部探针仅作只读展示，不可用时不影响授权计量，且绝不触发自动切线。

## 手动迁移与对账

1. 批量迁移按车位独立处理并串行化同一车位切换，先核验目标节点能力（含出口与 `unlimited-v1`），不兼容时要求显式处理。在线原机先尝试刷新最新快照，失联时冻结最后快照作为基线。
2. 目标以新分配 ID 继承剩余额度、期限、重置日、限制与出口策略；目标未确认前原订阅不变，失败时清理未生效的目标授权。
3. 目标确认后在同一主控事务内切换当前指针、记录基线与待撤权任务。订阅地址不变，一个车位始终只发布一个当前分配。原机失联期间旧凭据仍有使用风险，界面持续提示。
4. 原机恢复后自动撤权并补记最终增量，跨期超额仅结转新增欠量；确认原机永久丢失时由机主显式按最后快照结算。切回走同一流程，禁止自动切回。

例：100 GiB 额度，切换基线 36，目标新增 5，原机最终累计 38 → 已用 `36 + 5 + (38 - 36) = 43 GiB`，剩余 `57 GiB`；重复收到 38 时新增为 0。

## 本地采样与计量

托管 Agent 每 5 秒读取 Xray 用户计数器与在线来源并核对用户启停。Xray 进程换代、跨账期或到期边界均自动重建本地基线并无缝续算，不触发人工核对；仅在主控检测到计数回退或同序号冲突时标记待核对。本地计量边界与联调方法见 [Agent 本机 Xray 托管说明](../../agent/README.md#本机-xray-托管与联调)。
