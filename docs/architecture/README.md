# 系统架构

主控运行在独立的 Linux 控制机上，单一进程承载管理 API、公开订阅/查询服务和节点 mTLS 通信，各入口独立注册路由与鉴权。每台线路机只运行一个全静态 Rust Agent 管理本机原版 Xray，另有独立的 systemd 更新服务和离线运维工具负责安全隔离边界内的升级与迁移操作。

```mermaid
flowchart TB
    Owner[机主 · SSH 隧道] --> Console[正式 React 管理台]
    Console --> Admin[管理 API :18080]
    User[车友] --> Public[订阅与自助查询 :18081]

    subgraph Controller[主控进程]
        Admin
        Public
        DB[(主控 SQLite 023)]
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

    subgraph Line[线路服务器]
        Agent[Raydeck Agent]
        Ledger[(Agent SQLite 006)]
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

| 职责领域 | 实际实现路径 | 负责写入或协调的内容 |
| --- | --- | --- |
| 主控装配与自动更新检查 | `cmd/controller` | 路由装配、静态管理台嵌入、管理令牌轮换、Unix Socket 更新代理与每 15 分钟定时检查 |
| 管理接口与业务协调 | `internal/controller/admin` | 车友/车位/线路/落地/出口/分流/模板/核心任务/审计/异常结算/探针代理/机主账号与 TOTP |
| 节点通信、配置与迁移 | `internal/controller/nodes` | 节点心跳与长轮询唤醒、策略与入站/完整 JSON/路由/核心任务调度、手动批量切换与撤权、节点改名与移除 |
| 远程接入与证书管理 | `internal/controller/enroll` | 独立 Agent CA、一次性安装邀请、mTLS 领证与 90 天证书自动续期 |
| 车位周期与权益计算 | `internal/controller/seats` | 开通期延长/重开、月账本边界、自定义重置日与限制状态评估 |
| 订阅与自助查询渲染 | `internal/controller/subscriptions` | 通用 VLESS 与 Mihomo YAML 渲染、统一订阅页与免登录自助查询、最近拉取时间 |
| 用量入账与异常观测 | `internal/controller/usage` | 分配级累计水位推进、差额记账、跨期结转与计数回退待核对标记 |
| 配置校验规则 | `internal/controller/configuration` | 完整 JSON 校验、重复键/静态用户/托管入站冲突检查 |
| 离线运维与导入 | `cmd/raydeck-ops` | 主控/Agent 一致性热备与校验恢复、四库只读暂存与冲突分析 |
| Agent 启动与调度 | `agent/src/main.rs` | 参数解析、能力协商、长轮询、采样与上报调度 |
| 地区探测 | `agent/src/geo.rs` | 后台查询出口地区，进程内缓存地区名，随握手上报 |
| 节点通信 | `agent/src/transport.rs` | 领证与续期、直连 mTLS 和 WebSocket 隧道 |
| 本机计量与限制 | `agent/src/ledger.rs` | SQLite 迁移、策略与周期、用量快照、到期与限额判定 |
| Xray 管理 | `agent/src/xray.rs`、`agent/src/wire.rs` | 本机 gRPC 调用、用户核对与统计采样、协议消息子集 |
| 配置与入站 | `agent/src/publish.rs`、`agent/src/inbound.rs` | 发布调度、VLESS 入站校验与合并 |
| 路由与端口 | `agent/src/routing.rs`、`agent/src/ports.rs` | 出口兼容与路由合并、探测上报、端口预检 |
| 核心管理 | `agent/src/core.rs`、`agent/src/core/update.rs` | 核心状态与任务执行、核心和 GeoData 更新 |
| Go 协议与计费规则 | `internal/protocol`、`internal/shared/billing` | 节点协议消息类型与 UTC+8 自然月周期算法 |

跨模块写操作共享主控本地 SQLite 事务，网络调用一律放在事务外执行；主控与 Agent 禁止相互导入，禁止跨机读写 SQLite。

## 依赖与故障边界

- **主控离线自治**：主控持有期望状态，Agent 持有实际应用结果与原始计量。主控离线后，Agent 沿用本地已确认策略继续自然周期重置、流量计量、到期与限额处置，恢复连接后补报增量与待确认封禁。
- **身份与改名解耦**：主控 `020` 将面板显示 ID 与 Agent 客户端证书 CN 分离保存（`node_certificates`），服务器面板改名不影响既有 mTLS 认证，卸载命令仍按原证书名核验。
- **删除、退役与留账**：移除服务器、删除车友/车位/线路或换绑归属均通过退役快照保留历史账本与审计证据，自动解除主备绑定并排队撤权，不自动新建授权。
- **任务互斥与原子发布**：同一节点的配置发布、入站同步与路由同步共享单调递增配置版本号，且与核心变更任务（重启、升级、更新 GeoData）在主控侧和节点侧互斥，避免配置并发覆盖。
- **按需与分级同步**：策略使用长轮询（50 秒）+ 管理事务提交唤醒；用量每 15 分钟仅报变化项；IP 封禁每 2 秒本地检查、仅变化时上报（协议 1.4）；核心状态每 120 秒上报；出口路由状态（`routing-status`）在建连、重连、手动探测和发布成功时上报，协商 `telemetry-v1` 后，有自定义出口的在线节点默认每 30 秒额外探测并上报，托管节点默认每日探测三网回程。
- **更新权限隔离**：主控运行在最小权限与隔离网络内，不直接修改自身二进制；升级与定时版本检查均通过 Unix Socket 请求独立的 `raydeck-update@.service`，由其从 GitHub Releases 校验 `SHA256SUMS` 后下载、备份 SQLite、重启并做健康检查，失败自动回滚。
- **探针故障隔离**：探针数据仅用于管理台只读展示，探针不可用不影响授权与计量，整机流量不计入车位账本，也不据此自动切换线路。

## 手动迁移与对账

1. 批量迁移按车位独立处理、串行化同一车位切换，先检查目标出口能力，不兼容时要求机主显式选择。在线原机先尝试刷新最新快照，失联时冻结最后快照作为基线。
2. 目标使用新分配 ID 继承剩余额度、期限、重置日、限制与出口策略；目标未确认前原订阅不变，失败时清理未生效的目标授权。
3. 目标确认后在同一主控事务内切换当前指针、记录基线与待撤权任务。订阅地址不变，一个车位始终只发布一个当前分配。原机失联期间旧凭据仍有使用风险，界面持续提示。
4. 原机恢复后自动撤权并补记最终增量，跨期超额仅结转新增欠量；确认原机永久丢失时由机主显式按最后快照结算。切回走同一流程。

例：100 GiB 额度，切换基线 36，目标新增 5，原机最终累计 38 → 已用 `36 + 5 + (38 - 36) = 43 GiB`，剩余 `57 GiB`；重复收到 38 时新增为 0。

## 本地采样与计量

托管 Agent 每 5 秒读取 Xray 的用户计数器与在线来源，按本机策略核对用户启停。Xray 进程换代、跨账期或到期边界均自动重建本地基线并无缝续算，不触发人工核对；仅在主控检测到计数回退或同序号冲突时标记待核对。每 15 分钟上报有变化的累计用量，重连后补报。采样间隔内结束的短连接可能漏记来源，删除用户也无法保证已建立的连接立即中断。详见 [Xray 联调说明](../operations/xray.md)。
