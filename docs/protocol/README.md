# 节点通信契约

本页定义主控与线路 Agent 之间的双向 TLS 通信协议（当前版本 **`1.4`**）。Go 协议类型见 [internal/protocol](../../internal/protocol)，Rust 侧的请求调度与传输见 [main.rs](../../agent/src/main.rs) 和 [transport.rs](../../agent/src/transport.rs)。

## 连接、身份与版本协商

Agent 主动连接主控，采用 TLS 1.3 双向认证。主控按验证通过的客户端证书 CN 定位节点身份（主控 `020` 起通过 `node_certificates` 将证书 CN 与面板显示 ID 解耦，面板改名不影响 mTLS 认证），只允许访问本节点的策略、配置、路由与核心任务。管理端会话与公开订阅链接不能充当节点身份。

建连时通过 `POST /v1/hello` 交换主次版本、支持能力列表与已应用配置版本：
- **主版本冲突**：返回 `409` 与主控版本，停止下发并提示升级，Agent 保留本地已确认状态。
- **次版本协商**：返回 `200` 与双方较低的次版本；次版本只新增可选能力，缺少必需能力的指令在下发前被主控拒绝。

协议 1.4 的 `POST /v1/hello` 请求可附带 `region`，例如 `"region":"日本东京"`。Agent 启动时异步探测，仅发送本地格式化的地区名，不上传公网 IP 或原始响应。未取得结果时省略字段，成功后每轮握手沿用缓存，不额外发起握手。主控忽略缺失、空白、含控制字符、去除首尾空白后超过 64 个 Unicode 码点或主版本冲突的地区。仅自动模式接受更新，旧 Agent 无需升级。

协议 1.4 的 `POST /v1/hello` 另支持可选的 `publicIps` 与 `localIps`（各自最多 64 个合法公网单播 IPv4 或全球单播 IPv6，按地址族排序去重），用于在多 IP 主机（如多 IPv6 / 双栈落地机与多 IP 线路机）中展示可用绑定 IP 并自动驱动落地机白名单同步。Agent 通过 Linux 网卡地址枚举获取 `localIps`（过滤私网、回环、链路本地及临时/弃用地址），在网卡缺少对应地址族公网地址时辅以按地址族探测的 NAT 出口 IP 合并为 `publicIps`（可通过 `RAYDECK_IP_DETECT_DISABLE=1` 关闭外部探测）。当任一节点的 `publicIps` 发生变化时，Agent 会立即重新握手，主控落库后自动唤醒等待中的落地机拉取最新白名单。

## 通信频率与触发时机总表

| 通道 / 消息 | 方向 | 触发时机与频率 | 确认语义 |
| --- | --- | --- | --- |
| 普通心跳 `POST /v1/hello` | Agent → 主控 | 仅非托管本地演示节点，每 3 秒一次（离线阈值 12 秒） | 200 刷新在线与协商版本 |
| 托管策略 `POST /v1/policies` | Agent → 主控 | 长轮询最长等待 50 秒，管理事务提交即时唤醒（离线阈值 70 秒） | 执行后通过 `POST /v1/results` 确认 |
| 用量快照 `POST /v1/usage` | Agent → 主控 | 每 15 分钟仅上报有变化的客户端累计值，重连立即补报 | 主控事务落账返回 204 后推进序号 |
| 临时 IP 封禁 `POST /v1/blocks` | Agent → 主控 | 协议 1.4+，建连即查，此后每 2 秒检查本地有效封禁，仅变化时发送 | 204 在本次连接内去重，重连补报 |
| 配置 / 入站 / 路由 `GET/POST /v1/config` | 双向 | 策略轮询唤醒时按单调配置版本领取，完成后提交回执 | 相同回执幂等，冲突拒绝 |
| Reality SNI 候选 `POST /v1/sni-candidates` | Agent → 主控 | 仅管理员手动触发 | 返回 204，仅保存更新的结果 |
| 三网回程 `POST /v1/carrier-routes` | Agent → 主控 | 首次就绪 15 秒后、每 24 小时及手动触发 | 返回 204，按节点保留最新结果 |
| 防火墙 `POST /v1/firewall-status` | Agent → 主控 | 建连、重连、发布生效、回滚恢复、收到接管授权 | 协商 `firewall-v1` 后上报，返回 204 |
| 路由状态 `POST /v1/routing-status` | Agent → 主控 | 首次建连、断线重连、配置/路由发布成功、手动探测。有自定义出口的在线节点默认每 30 秒另报一次 | 返回 204，仅保存更新的 `reportedAt` |
| 核心状态 `POST /v1/core/status` | Agent → 主控 | 首次建连及每 120 秒 | 204 落库，旧时间戳忽略 |
| 核心运维任务 `GET/POST /v1/core/jobs` | 双向 | 管理事务唤醒领取最早 pending 任务，完成后提交终态回执 | 重复同回执返回 204，归属冲突 409 |
| 证书续期 `POST /v1/renew` | Agent → 主控 | 每 6 小时检查，剩余有效期不足 30 天时自动续期（证书 90 天） | 续期仅限当前已认证密钥 |
| 管理台前台刷新 | 浏览器 → 主控 | 正式管理台登录后统一每 15 秒刷新（含主控每 15 分钟更新缓存） | 仅读状态，不触发节点探测 |

## 重试与恢复语义

- 主控持久化未完成操作。Agent 校验目标分配与配置版本，拒绝旧版本覆盖新状态；执行后未及落盘即重启时，先核对实际运行态再补齐回执或重试。
- 用量快照按节点、分配、周期保存累计上下行与采样序号。主控在同一事务推进已确认水位并只记差额；重复或过时序号不重复扣费，正常单调快照忽略 `review` 标志以保持日常重启与跨期无感续算，仅在累计回退或同序号冲突时记录拒收快照并标记待核对（`review`）而不推进基线。
- 周期结束后仍保留未确认快照；重连时对齐配置、待撤权与历史计量，禁止把旧分配增量记入新分配。具体迁移算例见 [系统架构](../architecture/README.md#手动迁移与对账)。
- 协议变更必须验证确认丢失、乱序、重复投递、任一端重启、跨月离线和版本不兼容。

## 本地演示与普通节点（`heartbeat`）

未启用 `-managed-xray` 的本地演示节点每 3 秒向 `https://127.0.0.1:18443/v1/hello` 发送心跳（单次超时 5 秒）：

```json
{"major":1,"minor":4,"capabilities":["heartbeat"],"configVersion":0}
```

主控通过 `GET /api/nodes` 向管理台返回各节点 `id`、`certificateId`（改名后显示原证书名）、`major`、`minor`、`lastSeen`、`status`（`online` / `offline` / `incompatible` / `waiting`）以及能力标记。已就绪的 1.2+ 托管节点离线阈值 70 秒，其余为 12 秒。

## 托管策略与用量上报（`managed-v1`）

自协议 `1.1` 起双方在 hello 声明 `managed-v1`。普通握手、主版本冲突或超过离线阈值会阻止业务交换。请求体上限 1 MiB，每批最多 128 项，字段见 [sync.go](../../internal/protocol/sync.go)。

| 接口 | 输入与返回 |
| --- | --- |
| `POST /v1/policies` | 发送空对象，返回最新待执行策略数组。默认最多等待 2 秒，1.2+ Agent 携带 `X-Raydeck-Wait: 1` 时最长等待 50 秒（请求超时 55 秒，服务端写超时 60 秒），管理事务提交即时唤醒 |
| `POST /v1/results` | 提交 `assignment`、`version`、`applied`（非撤权安装成功时 1.3+ 附带 `uuid` 与可选 `flow`），返回 204 |
| `POST /v1/usage` | 提交 `assignment`、`period`、`sequence`、`sampled`、`upload`、`download`、`review`，返回 204；上报时间最多允许快于主控 1 分钟 |

托管 Agent 每轮先握手再拉取，失败等待 3 秒重试。Agent 拒绝低版本、同版本不同内容与撤权后恢复旧分配；重复请求重新核对实际状态并复用原客户端身份。

## 临时 IP 封禁同步（协议 `1.4`）

双端协商版本达到 `1.4` 时启用 `POST /v1/blocks`（任一端 ≤ 1.3 仅在本机执行封禁）。请求为 1～128 条 `IPBlock`（`assignment`、`opened`、`blockedUntil`，均为 Unix 毫秒），独立于用量序列、确认水位与异常检测。

Agent 在建连成功时立即读取本地授权，此后每 2 秒检查仍有效的封禁，仅发送新增或延长项，空闲无网络请求。主控仅对属于本节点、未撤权且开通期匹配的分配取更晚的 `ip_block_until`，忽略已过期或超过主控当前时间 10 分钟的条目。封禁到期按当前时间自动恢复，不发解封消息。

## 订阅、配置发布与迁移（`1.3` / `config-v1`）

- 启用 `-config-publisher` 的托管 Agent 额外声明 `config-v1`。`GET /v1/config` 获取待发布 `version` 与 `body`（`0` 表示无任务），`POST /v1/config` 提交 `version` 与 `applied`。
- 主控手动迁移前先请求在线原机重核策略（整批最多等 2 秒），Agent 在回执前优先补报待发快照。切换双方需 `1.3+` 同主版本，目标确认、指针替换与旧机撤权在同一事务提交。

## 远程托管安装（`enroll` / `renew`）

远程模式使用独立信任根（`local/agent-ca`），`POST /v1/enroll` 校验 10 分钟一次性凭据与 CSR 绑定公钥；`POST /v1/renew` 仅对当前有效密钥续期。证书过期后长期离线主机需人工恢复。

## 入站同步与端口预检（`inbound-v1`）

`inbound-v1` 依赖 `managed-v1` 与 `config-v1`。`GET /v1/config` 复用单调配置版本：完整发布带 `body`，入站编辑带 `inbound`（空 `body`）。Agent 合并本机 `config.json` 中已获准的 VLESS 入站后校验并重载。

### 删除托管入站（协议 `1.4` / `inbound-remove-v1`）

- Agent 在 hello 中同时声明 `managed-v1`、`config-v1`、`inbound-v1` 和 `inbound-remove-v1`。主控只向协商成功的节点下发删除任务并接受对应回执。仅支持旧版入站编辑的 Agent 仍可领取撤权策略，删除发布保持 `pending`，升级重连后继续。
- 删除线路或更换服务器、入站标签时，主控在归档事务内以原节点与原标签排队。主控库 `021` 的 `inbound_removals` 仅关联 `releases`，线路归档不影响重投。待处理期间禁止复用同一节点的该标签。
- `GET /v1/config` 返回形如 `{"version":7,"body":"","removeInbound":"demo-in"}` 的任务，删除与完整正文、入站编辑、路由发布互斥。Agent 只移除本机白名单中唯一匹配、无静态客户端的 VLESS 入站，拒绝 API 标签。执行前采样，沿用端口预检、校验、重载与回滚流程。目标已不存在时幂等成功，有中断的回滚记录时先通过发布脚本完成恢复。
- `POST /v1/config` 沿用同版本回执，删除不会创建订阅端点。Agent 保留本地白名单和历史账本。磁盘缺少标签时，仍向当前 Xray 实例核对入站，确认不存在或实际移除用户后才确认撤权，不确认新增授权。删除完成后再次核对运行实例。白名单内缺失的非 API、非锁定入站可在编辑时重建，TLS 仍需本地证书。重载检查程序须继承 `RAYDECK_CONFIG_DIR`。发布脚本须支持 `recover`，在握手探测和准备发布前持锁恢复未完成的回滚。

当配置 GET 响应头 `Raydeck-Port-Errors: 1` 时，Agent 失败回执可携带三段式 `portError`（`invalid`、`unavailable` 或 `<tcp|udp>/<port>/<xui|other|duplicate>`），主控不接收原始进程命令行或诊断全文。

## UFW 防火墙（协议 `1.4` 可选扩展 `firewall-v1`）

托管 Agent 同时配置 `RAYDECK_CONFIG_DIR` 和 `-config-publisher` 时默认声明能力，设置 `RAYDECK_UFW_DISABLE=1` 可关闭。主控仅向已协商 `config-v1` 且声明此能力的节点回显。未回显时 Agent 不执行对账和上报。授权复用配置轮询，避免增加独立轮询和对旧节点的请求。

`GET /v1/config` 可返回 `{"version":0,"body":"","firewallTakeovers":[{"port":443,"protocol":"tcp","rule":"allow 443/tcp","comment":"xray","requestId":"example-1"}]}`。每轮最多下发 128 项。即使版本为 0 也唤醒串行后台任务，不阻塞配置回执与策略同步。授权只适用于生效配置所需的端口，且当前协议、规则摘要和备注必须与授权完全一致。每次握手重新协商，未完成的请求跨重连保留。

已就绪的在线节点通过 mTLS 调用 `POST /v1/firewall-status`，请求体最大 64 KiB，拒绝未知字段。示例

```json
{"reportedAt":1760000000000,"state":"active","handledTakeoverIds":["example-0"],"managedPorts":[{"port":8443,"protocol":"tcp"}],"conflicts":[{"port":443,"protocol":"tcp","comment":"xray","rule":"allow 443/tcp"}]}
```

`reportedAt` 为正的 Unix 毫秒时间戳。Agent 本机持久化最近时间，下一次取当前时间与上次加 1 的较大值。主控仅用更晚时间更新状态，相同或旧时间返回 204，保留原快照。

接管完成、端口不再需要或指纹失效后，Agent 将对应的 `requestId` 放入 `handledTakeoverIds`（最多 128 个非空、无控制字符且不重复的字符串，每项最多 128 个码点）。主控独立于快照时间，按节点和请求 ID 精确清除授权。重复回执不会撤销重新批准产生的新 ID。暂时性执行失败保留仍匹配的授权并重试。

`state` 可为 `active`、`inactive`、`absent`、`error`。可选脱敏错误 `error` 最多 256 个码点。两个列表各最多 128 项，分别按端口（1–65535）与协议（tcp/udp）去重。备注和非空规则摘要各最多 128 个码点，文本均禁止控制字符。Agent 不发送 `takeoverPending`。非法报告返回 400，身份、在线状态或能力不符返回 403。

### 落地机白名单防火墙（`firewall-whitelist-v1`）

启用 `firewall-v1` 的托管 Agent 默认同时声明 `firewall-whitelist-v1`，主控确认后回显。`GET /v1/config` 在此能力生效时为所有已启用落地附带显式 `firewallPolicies` 数组（每项含 `port`、`protocol`、可选 `listenIp`、`restricted` 及规范化去重后的 `sources`，`/32` 与 `/128` 统一规范化为单 IP，拒绝 `0.0.0.0/0` 与 `::/0`）。主控同时通过 `X-Raydeck-Wake-Seq` 响应/请求头消除配置拉取与 `POST /v1/policies` 长轮询之间的唤醒空窗。

- 对托管落地入站（`raydeck-exit-in:*`），仅当显式收到 `restricted: false` 时才放行 `Anywhere`；缺失策略（如发布失败、回滚或待清理）时一律保持 Fail-Closed，严禁退化为公网放行。
- 对开启白名单（`restricted: true`）的落地端口，Agent 先核验 UFW 默认入站策略为 `deny`/`reject` 及受限 IPv6 监听的 `IPV6` 覆盖情况，再按地址族写入 `ufw allow proto <net> from <src> to <dest|any> port <port> comment raydeck-managed`；对账采用**先新增后删除**顺序，按编号删除前逐条重扫核对规则身份。
- `POST /v1/firewall-status` 可选附带 `whitelistedPorts`（按 `(port, protocol, listenIp)` 去重并校验地址族），上报受白名单约束且实际在 UFW 中生效的来源列表。

## 托管落地配置同步（`exit-v1`）

托管 Agent 同时配置 `RAYDECK_CONFIG_DIR` 与 `-config-publisher` 时默认声明 `exit-v1`，主控回显后可通过 `GET /v1/config` 下发互斥的 `exitSync`（包含确定性 SHA-256 `hash` 与 `exits[]`，每项含 `id`、`tag`、`protocol`、`listenIp`、`listenPort`、`credential`、`ipStrategy`、`outboundIpv4`、`outboundIpv6`）。当离线或繁忙节点恢复后拉取 `/v1/config` 时，主控自动补排待同步的变更或空列表清理任务；仅调整白名单且 Xray 配置哈希不变时不触发多余的配置发布。

- Agent 使用独立命名空间增量合并落地配置：入站 `raydeck-exit-in:<tag>`（`socks` 强制要求非空 `user:pass` 认证，拒绝降级无认证）、出站 `raydeck-exit-out:<tag>`（双栈同时指定 IPv4 与 IPv6 出站 IP 时拆为 `:v4` 与 `:v6` 两个带 `sendThrough` 的 `freedom` 出站，并启用 `routing.domainStrategy = "IPOnDemand"` 保证域名按解析结果精确走对应地址族）及 `raydeck-exit:*` 路由规则。
- 路由规则分层固定为 **API → 默认拦截（`raydeck:default-block-*`）→ 落地专属（`raydeck-exit:*`）→ 普通线路机分流（其余 `raydeck:*`）→ 其他本地规则**，确保双角色节点上的全局分流规则不会截获落地流量。
- 沿用主控预检 + Agent 端口冲突预检（支持同端口绑定在不同具体 IP 上）、`xray run -test` 校验、原子重载与失败回滚流程，完成后通过 `POST /v1/config` 回执确认。

## 全局出口与路由扩展（`routing-v1`）

- **能力声明与生效条件**（见 [agent/src/main.rs](../../agent/src/main.rs)）：托管 Agent 配置 `RAYDECK_CONFIG_DIR` 时在 hello 声明 `routing-v1`；实际执行路由配置发布需同时配置 `-config-publisher`（具备 `config-v1`），状态探测上报（`POST /v1/routing-status`）随发布程序一并装配。
- `GET /v1/config` 可返回 `routing` 对象（与 `inbound`、`body` 互斥），包含确定性 SHA-256 `hash`、`outbounds` 与按 `(priority, id)` 排序的 `rules`。车友条件在主控解析为本机有效 `raydeck-<assignment_id>@local.invalid`。
- Agent 从磁盘合并配置：`direct` 位于出口首位，保留 `block` 与本地出口；规则顺序为 **API 规则 → 原托管组前置本地规则 → 新托管规则 → 其余后置本地规则**（首次接管时全部非 API 本地规则置后），兼容展开旧版单服务器/单用户嵌套出口格式。
- `probeRequested` 独立于版本号。在首次建连（失败时下一轮握手重试直至成功）、断线重连、配置/路由发布成功或手动探测时上报 `POST /v1/routing-status`；外部出口并发 TCP 探测（超时 3 秒，仅测连通性不代表代理认证成功），内置出口返回 `0`，失败或纯 UDP 出口返回 `-1`。
- 新 Agent 在 hello 中声明 `telemetry-v1`，主控支持时回显。未回显时保留旧版事件上报格式，停用定时出口探测和自动回程探测。每次握手重新协商。
- 同时启用 `routing-v1` 和 `config-v1` 的已连接节点，若本地 `config.json` 有标签为 `direct`、`block`、`api` 以外的出口，默认每 30 秒探测并上报，无需打开管理台。`RAYDECK_ROUTING_PROBE_SECS` 单位为秒，1～4 按 5 计算，0 关闭定时任务，事件触发仍保留。
- 协议 1.4 的 `outbounds[]`（`OutboundProbe`）增加四个可选字段。真实 TCP 目标按标签、地址和端口统计最近 20 次连接结果，`samples` 为窗口样本数（1～20），`loss` 为连接失败百分比（0～100，四舍五入到一位小数）。目标变更、移除或 Agent 重启会重置窗口。内置、WireGuard 和无 TCP 目标的出口省略这两项。
- 合并路由时开启 Xray 的 `policy.system.statsOutboundUplink` 和 `statsOutboundDownlink`。Agent 只读查询本机出站计数器，用同一 Xray 实例相邻采样的字节差除以时间差，得到 `txBps`（前置到落地）和 `rxBps`（落地到前置），单位 B/s。首次采样、实例变更、计数回退、时间未递增或统计不可用时省略速率，不影响连通性上报。
- 旧 Agent 可省略全部新增字段。主控拒绝未知字段、非有限或越界的丢包率、负样本数、超过 20 的样本数和负速率（400）。重复或更早的有效报告返回 204，保留原记录。

## Agent 版本与自更新（协议 `1.4` 可选扩展）

`POST /v1/hello` 的 `agentVersion` 是二进制版本，与核心状态中的同名字段一致。默认值为 `dev`，可用 `-version` 或 `--version` 查看。主版本相符时主控去除首尾空白后保存，省略则清空，含控制字符或超过 64 个 Unicode 码点时忽略。

托管 Agent 默认声明 `agent-update-v1`，服务环境变量 `RAYDECK_AGENT_SELF_UPDATE=0` 可禁用。主控回显能力，仅正式标签 `v数字.数字.数字` 可作为 `agentUpdateTarget` 下发。版本未知（空串）或数字版本落后的节点在握手时领取手动任务，或按全局开关自动更新。自动任务同一目标最多尝试三次，失败后冷却十分钟。执行或重启超过五分钟仍以旧版握手，主控记录超时，本轮不重发。新版握手确认成功。旧版未声明能力的节点需要先人工安装支持自更新的版本。

Agent 从构建时指定的 GitHub 仓库下载目标 Release 的 `SHA256SUMS` 和对应架构压缩包，拒绝同版和降级。通过 SHA-256、解压大小和五秒版本预检后，备份并原子替换自身，只重启 `raydeck-agent.service`，保留 Xray 进程。首次成功握手清理备份。

已就绪的在线节点用 mTLS 调用 `POST /v1/agent-update`，例如 `{"target":"v1.2.3","state":"failed","error":"下载 Agent 失败"}`。状态允许 `updating`、`restarting`、`failed`，可选错误文本不得含控制字符，最多 512 个 Unicode 码点。请求上限 4 KiB，未知字段返回 400，身份或能力不符返回 403，目标或状态冲突返回 409，成功返回 204。

## Reality SNI 候选筛选（协议 `1.4` 可选扩展）

托管 Agent 在 hello 声明 `sni-probe-v1`，主控确认版本与托管能力后回显。管理员请求筛选后，主控唤醒长轮询。支持配置发布的节点在 `GET /v1/config` 中收到 `sniProbeRequested: true` 和 `sniProbeRequestedAt`（主控请求时间，Unix 毫秒），其余托管节点在 hello 响应中收到该字段。仅当能力有效且请求时间晚于最近结果时下发。Agent 合并执行中的请求，后台筛选，不占用发布锁，不自动修改入站。

Agent 请求 Cloudflare trace（优先 IPv4，失败回退双栈，每次 5 秒）判断地区。日韩用 `jp`，港澳台用 `hk`，新马印泰越菲用 `sg`，美国或加拿大命中美西机房用 `us-west`。其他地区或查询失败时地区为空。所有地区均测试 vkit 的 29 个测速站，另加对应地区库（日本 17、香港 10、新加坡 7、美西 15）。这些站点可见节点出口 IP。

并发最多 4 个域名，排除微软系域名和系统规范名、`getent hosts` 别名（命令可用时）、响应头命中 CDN 特征的站点。每次尝试限时 5 秒，非 CDN 失败最多新建连接重试一次。要求证书有效、TLS 1.3 并通过 ALPN 协商 h2，发送 HTTP/2 `HEAD /`。只计 TCP 连接耗时，四舍五入到毫秒。按耗时升序，同值按原库顺序，测速站优先。

`POST /v1/sni-candidates` 使用 mTLS，JSON 上限 32 KiB，拒绝未知字段。示例为日本节点的一次结果。

```json
{"requestedAt":1766699990000,"probedAt":1766700000000,"region":"jp","tested":46,"candidates":[{"domain":"www.tmu.ac.jp","group":"near","latencyMs":3}],"error":""}
```

`requestedAt` 必须原样回传本次 `sniProbeRequestedAt`，仅匹配当前待处理请求的报告可写入。`probedAt` 为正 Unix 毫秒，取主控请求时间加本次探测耗时，避免节点时钟偏差。超过主控当前时间 5 分钟的报告无效。`tested` 为 0～128，`candidates` 最多 64 项且不超过 `tested`，域名合法且忽略大小写后唯一，`group` 为 `speed` 或 `near`，`latencyMs` 为 0～60000 的整数。`error` 最多 256 个 Unicode 码点且不得含控制字符。未协商返回 403，格式非法返回 400。成功、重复及旧报告均返回 204，过期任务即使完成较晚也不会覆盖新结果。离线或上报失败时 Agent 在内存保留原报告，恢复握手后补报。

## 三网回程探测（协议 `1.4` 可选扩展）

已就绪的托管节点使用 mTLS 上报，无需 `routing-v1`。仅协商 `telemetry-v1` 后才接受手动探测请求。手动请求随 `GET /v1/config` 返回 `carrierTraceRequested: true`，即使配置版本为 0 也立即异步执行。没有配置发布器的托管节点仅在协商 `telemetry-v1` 后从 hello 响应读取同名字段。无请求时省略字段，旧 Agent 可忽略。主控在请求时间大于最近探测时间时持续下发，重连后仍有效。

协商 `telemetry-v1` 后，主控每次在 hello 响应中下发完整的 `carrierTraceTargets`。Agent 在处理探测请求前更新地址，每轮手动或定时探测并发使用同一份目标快照。旧 Agent 忽略新字段。缺失、非法或地址族不符的槽位各自回退到下表的广东 Zstatic CDN 默认目标，连接旧主控时全部恢复默认。

| 运营商 | IPv4 | IPv6 |
|---|---|---|
| 电信 | `ct4` gd-ct-v4.ip.zstaticcdn.com:80 | `ct6` gd-ct-v6.ip.zstaticcdn.com:80 |
| 联通 | `cu4` gd-cu-v4.ip.zstaticcdn.com:80 | `cu6` gd-cu-v6.ip.zstaticcdn.com:80 |
| 移动 | `cm4` gd-cm-v4.ip.zstaticcdn.com:80 | `cm6` gd-cm-v6.ip.zstaticcdn.com:80 |

目标可填域名、IPv4、IPv6，指定端口时使用 `域名:端口`、`IPv4:端口` 或 `[IPv6]:端口`。显式端口同时用于 TCP 和 UDP，取值为 1–65535 的十进制整数，禁止前导零、符号和空白。自定义目标省略端口时，TCP 使用 80，UDP 回退使用 33434。域名去掉一个末尾点并转小写，总长不超过 253 字节，至少两段，每段 1–63 字节，仅限 ASCII 字母、数字和非首尾的连字符。顶级域不能全为数字，禁止 `localhost`、`local`、`lan`、`internal`、`arpa`、`invalid` 后缀。Agent 在每轮探测时解析域名，选取首个符合槽位地址族和公网规则的地址，解析失败或无匹配时跳过该槽位。

两端仅接受公网单播 IPv4，排除私网、回环、链路本地、组播、未指定地址、有限广播及 `100.64.0.0/10`。IPv6 仅接受 `2000::/3` 全球单播地址，拒绝映射地址和区域标识。

Agent 首次就绪 15 秒后自动探测，间隔由 `RAYDECK_CARRIER_TRACE_SECS` 指定（默认 86400，0 仅关闭自动任务）。离线时等待重连，执行与上报期间合并重复触发。无 IPv6 路由可省略对应槽位。

Agent 优先用 Linux 非阻塞 TCP 连接发起 SYN，使用原始 ICMP / ICMPv6 套接字接收中间跳响应，校验引用报文的声明长度、目标地址与两端端口，内核已选定本地地址时还须匹配源地址。每路探测 TTL 1–30，每批 5 跳，按 TTL 还原顺序。TCP 每批最多等待 1.8 秒，通常覆盖首次 SYN 重传。收到 SYN-ACK 或 RST 视为到达，立即关闭连接，不发送应用数据。收到不可达响应时截断，目标地址本身不参与分类。

创建原始套接字失败（如缺少 `CAP_NET_RAW`）时自动回退到 UDP 错误队列，每批等待 900 毫秒，仅对缺失跳补发一次。TCP 探测中的静默跳不会触发整条路径切换到 UDP。两种方式均无需外部 traceroute 程序。

**隐私边界**　默认启用 Team Cymru ASN 查询。每轮六路完成后，Agent 将可查询的公网中间跳 IP 去重，通过一次**明文 TCP** 连接发送至 `whois.cymru.com:43`。服务方可见查询 IP 集合及连接来源，不发送跳序、槽位、节点标识和凭据。私网、回环、链路本地、文档和基准测试等特殊地址不参与查询。设置 Agent 环境变量 `RAYDECK_CARRIER_TRACE_ASN_LOOKUP=0` 可关闭第三方查询。

查询含解析和收发共限时 5 秒，响应上限 64 KiB。每个跳点优先采用返回的 BGP 起源 ASN，多 ASN 取末项。缺失或 `NA` 时该跳使用前缀，查询失败、超时、超限或禁用时整轮使用本地前缀。

按可见公网跳点推断线路，`asn` 表示线路对应的典型 ASN。规则参考 [TcpQuality](https://github.com/ibsgss/TcpQuality/blob/fb421a6/runTcpQuality-core.sh#L2386) 和 [RIPEstat AS58807 公告前缀](https://stat.ripe.net/data/announced-prefixes/data.json?resource=AS58807)。

- 电信 IPv4 仅在 `59.43.245.0/24` 的 CN2 跳之后首个非 CN2 公网跳为 163 或电信接入网（AS4134、4811、4812、4847、23724），且后续未重回 CN2 时推断 CN2 GT。未命中 GT 时，AS23764 显示 `CTG GIA`（premium），AS4809 显示 `CN2 GIA`。IPv6 不推断 GT。
- 联通分开识别国际入口 AS10099 和境内 9929、4837。仅见国际入口时可显示 `10099`（optimized），不据此推断 9929。
- 移动优先识别 AS58807 的 `223.120.128.0/17`、部分更具体的 IPv4 前缀和 `2402:4f00:f000::/36`。后续普通移动骨干跳不覆盖 CMIN2，单独出现 `2409:8080::/32` 仅按普通移动线路展示。

ICMP 过滤、不同源端口的等价多路径分流、前缀归属变化及 UDP 与 TCP 路径差异均可能影响结果。结果仅供展示，不改变线路。向主控上报的 `detail` 仅说明探测方式及推断来源，或标记「未识别骨干」「无有效响应」，不含跳点 IP。

`POST /v1/carrier-routes` 请求示例

```json
{"probedAt":1700000000000,"routes":[{"slot":"ct4","line":"CN2 GIA","tier":"premium","asn":"AS4809","detail":"TCP探测·ASN推断","probedAt":1700000000000}]}
```

两级 `probedAt` 都是正的 Unix 毫秒。数组最多 6 项，`slot` 取 `ct4/cu4/cm4/ct6/cu6/cm6` 且不重复。等级 `tier` 取 `premium/optimized/standard/detour/unknown`。`line` 非空，最多 32 字符，可选 `asn` 和脱敏 `detail` 分别最多 16 和 128 字符，均禁止控制字符。未知字段或非法内容返回 400。主控只接受时间不早于已有结果的整批报告，重复或过期上报均返回 204。

## Xray 核心管理（`core-v1`）

托管 Agent 配置 `RAYDECK_XRAY_BIN` 及 `RAYDECK_RELOAD` 或 `RAYDECK_CONFIG_DIR` 后声明 `core-v1`，结构体见 [core.go](../../internal/protocol/core.go)。

| 方法与路径 | 行为 |
| --- | --- |
| `POST /v1/core/status` | 建连成功及每 120 秒提交 `CoreStatus`（核心版本、路径、systemd 状态、启动时间、Probe、架构、协议版本与 GeoData 元信息），返回 204 |
| `GET /v1/core/jobs` | 领取本节点最早 `pending` 任务并原子转为 `running`，无任务返回空对象 |
| `POST /v1/core/jobs` | 提交 `CoreJobResult`（`succeeded` / `failed`、诊断错误、日志或配置与可选最新状态），重复同回执返回 204，归属或终态冲突返回 409 |

配置自检失败时 `error` 返回脱敏后的末尾有效诊断（最长 1536 字节）并保留原核心。
