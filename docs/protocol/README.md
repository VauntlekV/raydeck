# 节点通信契约

本页定义主控与线路/落地 Agent 之间的双向 TLS 通信协议（当前版本 **`1.4`**）。Go 协议类型见 [internal/protocol](../../internal/protocol)，Rust 侧调度与传输见 [main.rs](../../agent/src/main.rs) 与 [transport.rs](../../agent/src/transport.rs)。

## 连接、身份与版本协商

Agent 主动连接主控，采用 TLS 1.3 双向认证。主控按验证通过的客户端证书 CN 定位节点身份（`node_certificates` 将证书 CN 与面板显示 ID 解耦，面板改名不影响认证），仅允许访问本节点的策略、配置、落地、路由与核心任务。管理端会话与公开订阅链接不能充当节点身份。

建连时通过 `POST /v1/hello` 交换主次版本、能力列表与已应用配置版本：

- **主版本冲突**：返回 `409` 与主控版本，停止下发并提示升级，Agent 保留本机已确认状态。
- **次版本协商**：返回 `200` 与双方较低的次版本；次版本只新增可选能力，缺少必需能力的指令在下发前被主控拒绝。
- **出口地区（`region`）**：1.4 握手可附带本地格式化地区名（如 `"日本东京"`），不上传公网 IP 或原始响应；未取得时省略，成功后进程内缓存沿用。主控忽略空白、含控制字符或超 64 个 Unicode 码点的值，仅自动模式接受更新。
- **公网/本地 IP（`publicIps` / `localIps`）**：1.4 握手可选附带各最多 64 个公网单播 IPv4 或全球单播 IPv6（按地址族排序去重），用于多 IP 绑定展示与落地机白名单自动同步。Agent 优先枚举 Linux 网卡地址并过滤私网/回环/链路本地/临时弃用地址，缺少对应族公网地址时辅以 NAT 出口探测（`RAYDECK_IP_DETECT_DISABLE=1` 可关闭）；任一节点 `publicIps` 变更时立即重新握手，主控落库后唤醒等待中的落地机拉取最新白名单。

## 通信频率与触发时机总表

| 通道 / 消息 | 方向 | 触发时机与频率 | 确认语义 |
| --- | --- | --- | --- |
| 普通心跳 `POST /v1/hello` | Agent → 主控 | 仅非托管本地演示节点，每 3 秒一次（离线阈值 12 秒） | 200 刷新在线与协商版本 |
| 托管策略 `POST /v1/policies` | Agent → 主控 | 长轮询最长等待 50 秒，管理事务提交即时唤醒（离线阈值 70 秒） | 执行后通过 `POST /v1/results` 确认 |
| 用量快照 `POST /v1/usage` | Agent → 主控 | 每 15 分钟仅上报有变化的增量，车位本地判定耗尽或重连时立即补报 | 主控事务落账返回 204 后推进序号 |
| 临时 IP 封禁 `POST /v1/blocks` | Agent → 主控 | 协议 1.4+，建连即查，此后每 2 秒检查本地有效封禁，仅变化时发送 | 204 本连接内去重，重连补报 |
| 配置 / 入站 / 落地 / 路由 `GET/POST /v1/config` | 双向 | 策略轮询唤醒时按单调配置版本领取，完成后提交回执 | 相同回执幂等，冲突拒绝 |
| 防火墙状态 `POST /v1/firewall-status` | Agent → 主控 | 协商 `firewall-v1` 后于建连、重连、发布生效、回滚或接管后上报 | 返回 204，按时间戳防回退 |
| 路由状态 `POST /v1/routing-status` | Agent → 主控 | 建连、重连、发布成功、手动探测；有自定义出口的在线节点默认每 30 秒另报 | 返回 204，仅保存更新的 `reportedAt` |
| Reality SNI 候选 `POST /v1/sni-candidates` | Agent → 主控 | 仅管理员手动触发 | 返回 204，仅保存匹配且更新的结果 |
| 三网回程 `POST /v1/carrier-routes` | Agent → 主控 | 首次就绪 15 秒后、每 24 小时及手动触发 | 返回 204，按节点保留最新结果 |
| 核心状态 `POST /v1/core/status` | Agent → 主控 | 首次建连及每 120 秒 | 204 落库，旧时间戳忽略 |
| 核心运维任务 `GET/POST /v1/core/jobs` | 双向 | 管理事务唤醒领取最早 pending 任务，完成后提交终态回执 | 重复同回执返回 204，归属冲突 409 |
| Agent 自更新状态 `POST /v1/agent-update` | Agent → 主控 | 自更新进入 `updating` / `restarting` / `failed` 时上报 | 返回 204，目标/状态冲突 409 |
| 证书续期 `POST /v1/renew` | Agent → 主控 | 每 6 小时检查，剩余不足 30 天时自动续期（证书 90 天） | 续期仅限当前已认证密钥 |
| 管理台前台刷新 | 浏览器 → 主控 | 登录后每 15 秒刷新（含主控 15 分钟更新缓存） | 仅读状态，不触发节点探测 |

## 重试与恢复语义

- 主控持久化未完成操作。Agent 校验目标分配与配置版本，拒绝旧版本覆盖新状态；执行后未及落盘即重启时，先核对实际运行态再补齐回执或重试。
- 用量快照按节点、分配、周期保存累计上下行与采样序号。主控在同一事务推进水位并只记差额；重复或过时序号不重复扣费，正常单调快照忽略 `review` 标志以保持日常重启与跨期无感续算，仅在累计回退或同序号冲突时记录拒收快照并标记待核对而不推进基线。
- 周期结束后仍保留未确认快照；重连时对齐配置、待撤权与历史计量，禁止把旧分配增量记入新分配。迁移算例见 [系统架构](../architecture/README.md#手动迁移与对账)。
- 协议变更必须验证确认丢失、乱序、重复投递、任一端重启、跨月离线与版本不兼容。

## 本地演示、托管策略与不限席位（`heartbeat` / `managed-v1` / `unlimited-v1`）

- **普通心跳（`heartbeat`）**：未启用 `-managed-xray` 的本地演示节点每 3 秒发 `{"major":1,"minor":4,"capabilities":["heartbeat"],"configVersion":0}`（超时 5 秒），离线阈值 12 秒；已就绪的 1.2+ 托管节点离线阈值 70 秒。
- **托管同步（`managed-v1`）**：自 `1.1` 起声明。请求体上限 1 MiB，每批最多 128 项，结构体见 [sync.go](../../internal/protocol/sync.go)。托管 Agent 每轮先握手再拉取，失败等 3 秒重试；拒绝低版本、同版本不同内容与撤权后恢复旧分配，重复请求重新核对状态并复用原客户端凭据。

| 接口 | 输入与返回 |
| --- | --- |
| `POST /v1/policies` | 发送空对象，返回最新待执行策略数组。默认最多等 2 秒，1.2+ 携带 `X-Raydeck-Wait: 1` 时最长等待 50 秒（请求超时 55 秒，服务端写超时 60 秒），管理事务提交即时唤醒 |
| `POST /v1/results` | 提交 `assignment`、`version`、`applied`（非撤权安装成功时 1.3+ 附带 `uuid` 与可选 `flow`），返回 204 |
| `POST /v1/usage` | 提交 `assignment`、`period`、`sequence`、`sampled`、`upload`、`download`、`review`，返回 204；上报时间最多快于主控 1 分钟 |

- **不限流量与无限期席位（`unlimited-v1`）**：托管 Agent 在 hello 中默认声明 `unlimited-v1`，主控确认后回显。策略中 `expires = 0` 表示永不过期、`quota = 0` 表示默认不限流量、`overrideBytes = -1` 表示当期不限（`0` 仍表示无当期覆盖）。未协商 `unlimited-v1` 的旧节点不会收到任何含上述字段的策略，管理端对其分配或调整不限席位会直接返回 `409 unlimited_unsupported`。

## 临时 IP 封禁同步（协议 `1.4`）

双端协商版本达到 `1.4` 时启用 `POST /v1/blocks`（任一端 ≤ 1.3 仅在本机执行封禁）。请求为 1～128 条 `IPBlock`（`assignment`、`opened`、`blockedUntil`，Unix 毫秒），独立于用量序列与水位。Agent 建连即查，此后每 2 秒检查本地有效封禁，仅发送新增或延长项，空闲无请求。主控仅对本节点未撤权且开通期匹配的分配取更晚的 `ip_block_until`，忽略已过期或超前主控 10 分钟的条目；到期自动恢复，不发解封消息。

## 配置发布、手动迁移与远程接入（`config-v1` / `enroll` / `renew`）

- **配置发布（`config-v1`）**：启用 `-config-publisher` 的托管 Agent 声明 `config-v1`。`GET /v1/config` 获取待发布 `version` 与互斥任务载荷（`body` / `inbound` / `removeInbound` / `exitSync` / `routing`，`version = 0` 表示无配置任务），`POST /v1/config` 提交 `version`、`applied` 与可选 `portError`。主控同时通过 `X-Raydeck-Wake-Seq` 头消除配置拉取与策略长轮询之间的唤醒空窗。
- **手动迁移**：切换双方需 `1.3+` 同主版本；主控先请求在线原机重核策略（整批最多等 2 秒），Agent 回执前优先补报待发快照；目标确认、指针替换与旧机撤权在同一事务提交。
- **远程接入（`enroll` / `renew`）**：使用独立信任根（`local/agent-ca`）。`POST /v1/enroll` 校验 10 分钟一次性凭据与 CSR 绑定公钥；`POST /v1/renew` 仅对当前有效密钥续期。证书过期后长期离线主机须人工恢复。

## 多协议入站同步、删除与端口预检（`inbound-v1` / `inbound-v2` / `inbound-remove-v1`）

依赖 `managed-v1` 与 `config-v1`，复用 `GET/POST /v1/config` 单调版本号。

- **基础与多协议入站（`inbound-v1` / `inbound-v2`）**：`inbound-v1` 支持标准 VLESS（TCP / XHTTP + 明文 / TLS / Reality）。同时配置 `RAYDECK_CONFIG_DIR` 与 `-config-publisher` 的新版 Agent 额外声明 `inbound-v2`，支持以下扩展（结构体与校验见 [inbound.go](../../internal/protocol/inbound.go)）：
  - **协议**：`vless`（支持原生后量子加密 `vlessEncryption` / `vlessDecryption`，格式 `mlkem768x25519plus.<native|xorpub|random>.*`）、`vmess`、`trojan`、`shadowsocks`（2022-blake3-aes-128/256-gcm 与传统 AEAD）及 `hysteria`（Hysteria 2，含 `hyObfsPassword`、`hyUpMbps`、`hyDownMbps`、`hyMasqUrl`）。
  - **传输**：`tcp`、`xhttp`（仅 VLESS）、`ws`、`httpupgrade`、`grpc`（`grpcServiceName`/`grpcAuthority`/`grpcMultiMode`）、`hysteria`（仅 Hysteria 2）。
  - **TLS 证书模式**：支持自签证书（`tlsCertMode: "self_signed"`，Agent 本机自动生成并管理证书）与指定路径（`tlsCertMode: "files"` + `tlsCertFile`/`tlsKeyFile`），可选 `tlsInsecure`。
  - **默认监听与动态入站标识**：新建入站未显式指定 `listen` 时默认监听 `0.0.0.0`（保留已有入站的显式监听地址，面板提供 `127.0.0.1` 快捷切换）。独立发布模式（同时配置 `RAYDECK_CONFIG_DIR` 与 `-config-publisher`）下，Agent 支持动态创建、持久化（`inbound_specs`）并管理任意合法自定义 `inboundTag`（拒绝 `api`、`raydeck-exit-in:*`、空白/控制符/`>`、超 128 字节以及含静态客户端的非托管入站），不再受限于初始 `managed.json` 中的单个 `raydeck-in`。
  - 若请求包含任一 v2 字段而节点未声明 `inbound-v2`，主控拒绝并返回 `409 inbound_v2_unsupported`。
- **删除托管入站（`inbound-remove-v1`）**：删除线路或换绑服务器/入站标签时，主控在归档事务内经 `inbound_removals` 排队并在待处理期间禁止复用该节点上的该标签。`GET /v1/config` 返回 `{"version":N,"body":"","removeInbound":"<tag>"}`。Agent 仅移除已托管入站集合（初始 `managed.json` 与动态持久化的入站）中唯一匹配、无静态客户端的非 API / 非落地入站；执行前先采样并沿用端口预检、校验、重载与回滚，目标已不存在时幂等成功；有未完成回滚记录时须先通过发布脚本 `recover` 恢复。磁盘缺少标签时仍向运行中 Xray 核对以安全确认撤权，不确认新增授权。
- **端口冲突预检**：当 `GET /v1/config` 响应带 `Raydeck-Port-Errors: 1` 时，失败回执可携带三段式 `portError`（`invalid`、`unavailable` 或 `<tcp|udp>/<port>/<xui|other|duplicate>`），主控不接收原始进程命令行。

## UFW 防火墙与落地白名单（`firewall-v1` / `firewall-whitelist-v1`）

托管 Agent 同时配置 `RAYDECK_CONFIG_DIR` 与 `-config-publisher` 时默认声明 `firewall-v1` 与 `firewall-whitelist-v1`（`RAYDECK_UFW_DISABLE=1` 可关闭）。主控仅向已协商 `config-v1` 的节点回显。

- **规则接管授权**：`GET /v1/config` 附带最多 128 项 `firewallTakeovers`（含 `port`、`protocol`、`rule`、`comment`、`requestId`），即使 `version = 0` 也唤醒后台串行对账，不阻塞配置发布。授权仅对生效配置所需端口且指纹完全匹配时生效。
- **状态上报**：`POST /v1/firewall-status`（上限 64 KiB，拒未知字段）提交 `reportedAt`（本机单调递增 Unix 毫秒）、`state`（`active`/`inactive`/`absent`/`error`）、可选脱敏 `error`（≤ 256 码点）、`handledTakeoverIds`（≤ 128 项，主控独立按节点与 ID 精确清除授权）、`managedPorts`、`whitelistedPorts`（见下文）与 `conflicts`（各 ≤ 128 项，文本 ≤ 128 码点且无控制字符）。非法返回 400，身份/能力不符返回 403，旧时间返回 204 保留原快照。
- **落地机白名单（`firewall-whitelist-v1`）**：主控通过 `GET /v1/config` 的 `firewallPolicies` 数组为所有启用落地显式下发 `port`、`protocol`、可选 `listenIp`、`restricted` 与规范化去重后的 `sources`（`/32`、`/128` 归一为单 IP，拒绝 `0.0.0.0/0` 与 `::/0`）。
  - 托管落地入站（`raydeck-exit-in:*`）仅在显式收到 `restricted: false` 时放行公网；策略缺失时一律 **Fail-Closed**。
  - `restricted: true` 时先核验 UFW 默认入站策略为 `deny`/`reject` 与 IPv6 覆盖，按地址族写入带 `raydeck-managed` 备注的来源放行规则，遵循**先新增后删除**顺序并在删除前逐条复扫核对。
  - `POST /v1/firewall-status` 附带 `whitelistedPorts` 上报实际生效的来源列表。

## 托管落地配置同步（`exit-v1`）

同时配置 `RAYDECK_CONFIG_DIR` 与 `-config-publisher` 的托管 Agent 默认声明 `exit-v1`。主控通过 `GET /v1/config` 下发互斥的 `exitSync`（含确定性 SHA-256 `hash` 与 `exits[]`，每项含 `id`、`tag`、`protocol`、`listenIp`、`listenPort`、`credential`、`ipStrategy`、`outboundIpv4`、`outboundIpv6`）。离线或繁忙节点恢复拉取时主控自动补排待同步变更或空列表清理；仅调整白名单且配置哈希不变时不触发多余发布。

- Agent 使用独立命名空间增量合并：入站 `raydeck-exit-in:<tag>`（`socks` 强制要求非空 `user:pass`）、出站 `raydeck-exit-out:<tag>`（双栈同时指定 IPv4/IPv6 出站 IP 时拆为 `:v4`/`:v6` 两个带 `sendThrough` 的 `freedom` 出站，并启用 `routing.domainStrategy = "IPOnDemand"`）与 `raydeck-exit:*` 规则。
- 路由分层固定为：**API → 默认拦截（`raydeck:default-block-*`）→ 落地专属（`raydeck-exit:*`）→ 普通线路分流（其余 `raydeck:*`）→ 其他本地规则 → 节点默认兜底（`raydeck:default-outbound`）**，确保双角色节点全局分流不截获落地流量。
- 沿用端口预检（支持同端口绑定在不同具体 IP）、`xray run -test`、原子重载与回滚，通过 `POST /v1/config` 回执确认。

## 全局出口、有序路由与遥测（`routing-v1` / `telemetry-v1`）

- **路由发布（`routing-v1`）**：配置 `RAYDECK_CONFIG_DIR` 时声明，实际发布与探测随 `-config-publisher` 装配。`GET /v1/config` 返回互斥的 `routing` 对象（含 SHA-256 `hash`、`outbounds` 与按 `(priority, id)` 排序的 `rules`，车友条件在主控解析为 `raydeck-<assignment_id>@local.invalid`；当节点默认兜底出口非 `direct` 且本机可用时，主控在末尾追加 `ruleId: "default-outbound"`、`network: "tcp,udp"` 兜底规则）。Agent 合并时保持 `direct` 居首，保留 `block` 与本地出口，规则顺序为 **API → 默认拦截（`raydeck:default-block-*`）→ 落地专属（`raydeck-exit:*`）→ 普通线路分流（其余 `raydeck:*`）→ 其他本地规则 → 节点默认兜底（`raydeck:default-outbound`）**，并兼容展开旧版单服务器/单用户嵌套出口。
- **默认出口（`routing-default-outbound-v1`）** 与 `config-v1`、`routing-v1` 一同协商。只有声明三项能力的节点才能接收含 `default-outbound` 的发布。重连降级后，主控保留待发布任务，GET 返回 `version = 0` 并省略路由载荷，POST 回执返回 409。重新协商成功后可继续领取。普通路由仍兼容旧节点。
- 为避免兜底规则提前匹配、跳过域名解析后的 IP 分流，Agent 在启用默认兜底或双栈落地分流时将 `routing.domainStrategy` 设为 `IPOnDemand`。两者分别记录首次启用前的策略，最后一方停用时仅在当前值仍为 `IPOnDemand` 时恢复原值，空值按 `IPIfNonMatch` 处理。
- **出口探测与遥测（`telemetry-v1`）**：`probeRequested` 独立于版本号，于首次建连、重连、发布成功或手动探测时上报 `POST /v1/routing-status`（外部出口并发 TCP 探测，3 秒超时，仅测连通性；内置出口返回 `0`，失败或纯 UDP 返回 `-1`）。
  - 协商 `telemetry-v1` 后，有非内置出口的在线节点默认每 30 秒自动探测上报（`RAYDECK_ROUTING_PROBE_SECS` 可调，1–4 按 5 秒计，0 关闭定时任务但保留事件触发）。
  - 协议 1.4 的 `outbounds[]`（`OutboundProbe`）支持四个可选统计字段：最近 20 次 TCP 探测窗口的 `samples`（1–20）与 `loss`（0–100，保留一位小数，内置/WireGuard/无 TCP 目标省略），以及由本机 Xray 出站统计（合并路由时自动开启 `statsOutboundUplink`/`Downlink`）算得的 `txBps`（前置→落地）与 `rxBps`（落地→前置），单位 B/s。非法或越界值返回 400，旧时间戳返回 204 保留原记录。

## Agent 版本与自更新（`agent-update-v1`）

`POST /v1/hello` 的 `agentVersion`（默认 `dev`，≤ 64 码点无控制字符）随握手同步。托管 Agent 默认声明 `agent-update-v1`（`RAYDECK_AGENT_SELF_UPDATE=0` 禁用）。仅正式 SemVer 标签 `vX.Y.Z` 可作为 `agentUpdateTarget` 下发；版本未知或落后的节点领取手动或自动更新任务（自动任务同目标最多尝试 3 次，失败冷却 10 分钟，执行/重启超 5 分钟记超时），拒绝同版和降级。

Agent 从构建期绑定的 GitHub 仓库下载 `SHA256SUMS` 与对应架构包，校验哈希、解压体积并做 5 秒版本预检后原子替换自身，仅重启 `raydeck-agent.service` 而不中断 Xray，首次新版握手成功后清理备份。状态变化通过 `POST /v1/agent-update`（≤ 4 KiB，状态 `updating`/`restarting`/`failed`，脱敏 `error` ≤ 512 码点）上报，返回 204（冲突 409）。

## Reality SNI 候选筛选（`sni-probe-v1`）

托管 Agent 默认声明 `sni-probe-v1`。管理员触发后，主控唤醒长轮询并在 `GET /v1/config`（无发布器节点在 hello 响应）下发 `sniProbeRequested: true` 与 `sniProbeRequestedAt`。Agent 后台异步筛选、不占发布锁、不自动改入站：

- 先经 Cloudflare trace（优先 IPv4，失败退双栈，5 秒超时）判定地区（`jp` / `hk` / `sg` / `us-west` 或空），测试 29 个测速站加对应地区站点库（最多 4 并发，单次 5 秒，非 CDN 失败重试 1 次）。
- 排除微软系、系统规范名、`getent hosts` 别名与命中 CDN 响应头的站点；要求有效证书、TLS 1.3 + ALPN `h2` 并发送 `HEAD /`，按 TCP 建连耗时升序、测速站优先排序。
- 通过 `POST /v1/sni-candidates`（≤ 32 KiB，拒未知字段）上报 `requestedAt`（须原样回传匹配当前任务）、`probedAt`（请求时间 + 耗时，不得超前主控 5 分钟）、`region`、`tested`（0–128）、`candidates`（≤ 64，去重域名、`group` 为 `speed`/`near`、`latencyMs` 0–60000）与脱敏 `error`（≤ 256 码点）。离线缓存内存，重连补报。

## 三网回程探测（`telemetry-v1`）

已就绪托管节点协商 `telemetry-v1` 后启用，无需 `routing-v1`：首次就绪 15 秒后自动探测，间隔由 `RAYDECK_CARRIER_TRACE_SECS` 控制（默认 86400 秒，0 关闭定时但保留手动触发）。手动请求经 `GET /v1/config`（无发布器经 hello 响应）的 `carrierTraceRequested: true` 下发。

主控每次 hello 响应下发完整 `carrierTraceTargets`，缺失或非法槽位回退到广东 Zstatic CDN 默认目标：

| 运营商 | IPv4 | IPv6 |
| --- | --- | --- |
| 电信 | `ct4` `gd-ct-v4.ip.zstaticcdn.com:80` | `ct6` `gd-ct-v6.ip.zstaticcdn.com:80` |
| 联通 | `cu4` `gd-cu-v4.ip.zstaticcdn.com:80` | `cu6` `gd-cu-v6.ip.zstaticcdn.com:80` |
| 移动 | `cm4` `gd-cm-v4.ip.zstaticcdn.com:80` | `cm6` `gd-cm-v6.ip.zstaticcdn.com:80` |

- **目标格式与校验**：支持域名、公网单播 IPv4（排除私网/回环/链路本地/组播/未指定/广播/`100.64.0.0/10`）或 `2000::/3` 全球单播 IPv6，可带十进制端口 1–65535（无前导零，IPv6 用 `[IPv6]:端口`；省略端口时 TCP 用 80、UDP 回退用 33434）。域名去掉末尾单点并转小写，2–253 字节，多标签，禁止纯数字顶级域与 `localhost`/`local`/`lan`/`internal`/`arpa`/`invalid` 后缀。
- **探测机制**：优先非阻塞 TCP SYN + 原始 ICMP/ICMPv6 套接字（TTL 1–30，每批 5 跳、超时 1.8 秒），缺少 `CAP_NET_RAW` 时自动回退 UDP 错误队列（每批 900 ms，缺失跳补发一次），无需外部 `traceroute`。
- **隐私边界与分类**：默认经单次明文 TCP 向 `whois.cymru.com:43` 查询去重后的公网中间跳 ASN（限时 5 秒、上限 64 KiB，不传跳序/槽位/节点标识，设置 `RAYDECK_CARRIER_TRACE_ASN_LOOKUP=0` 可改用纯本地前缀）。分类参考 TcpQuality 与 RIPEstat AS58807 公告前缀：电信 IPv4 区分 `CN2 GT`、`CTG GIA`（AS23764）与 `CN2 GIA`（AS4809）；联通区分 AS10099 / 9929 / 4837；移动优先识别 AS58807（`223.120.128.0/17` 及 `2402:4f00:f000::/36`）。结果仅供展示，不改动路由。
- **上报格式**：`POST /v1/carrier-routes` 提交 `probedAt` 与最多 6 项 `routes[]`（`slot`、`line` ≤ 32 字符、`tier` 为 `premium`/`optimized`/`standard`/`detour`/`unknown`、可选 `asn` ≤ 16、脱敏 `detail` ≤ 128 不含跳点 IP、`probedAt`）。仅接受不早于已有结果的报告，重复或过期返回 204。

## Xray 核心管理（`core-v1`）

托管 Agent 配置 `RAYDECK_XRAY_BIN` 及 `RAYDECK_RELOAD` 或 `RAYDECK_CONFIG_DIR` 后声明 `core-v1`，结构体见 [core.go](../../internal/protocol/core.go)。

| 方法与路径 | 行为 |
| --- | --- |
| `POST /v1/core/status` | 建连及每 120 秒提交 `CoreStatus`（核心版本、路径、systemd 状态、启动时间、Probe、架构、协议版本与 GeoData 元信息），返回 204 |
| `GET /v1/core/jobs` | 领取本节点最早 `pending` 任务并原子转为 `running`，无任务返回空对象 |
| `POST /v1/core/jobs` | 提交 `CoreJobResult`（`succeeded` / `failed`、脱敏诊断 ≤ 1536 B、日志或配置与可选最新状态），重复同回执返回 204，归属或终态冲突返回 409 |
