# 管理与公开 API

[主控一键安装](../operations/README.md#主控部署与管理systemd)默认随机分配回环端口，下文示例采用开发默认值。管理入口监听 `http://127.0.0.1:18080/api/admin`（及 `GET /api/nodes`），仅限本机或 SSH 隧道访问，严禁公网暴露或普通反代；公开订阅与车友门户单独监听 `http://127.0.0.1:18081`。

主控每次启动轮换 `local/admin.token`（`0600`），供自动化脚本使用 `Authorization: Bearer <token>` 调用，与浏览器会话互不通用，严禁写入 URL、日志或前端产物：

```sh
raydeck_admin() {
    printf 'Authorization: Bearer %s\n' "$(cat local/admin.token)" |
        curl --fail-with-body -sS -H @- "http://127.0.0.1:18080/api/admin$1" "${@:2}"
}
raydeck_admin /members
raydeck_admin /seats
```

## 通用约定

除明确注明外，以下路径均相对 `/api/admin`：创建返回 `201` + `{"id":"…"}`，读取返回 `200`，变更成功返回 `204`。常规 JSON 请求体上限 **16 KiB** 且拒绝未知字段（例外：`POST /nodes/{id}/config` 上限 256 KiB，`PUT /subscriptions/template` 接收完整 YAML 文本）。时间均为 Unix 毫秒，流量均为非负原始字节。

常见错误码：`400 invalid_input`、`401`（未登录或凭据错误）、`404 not_found`、`409`（`stale` / `constraint` / `node_busy` / `route_publishing` / `backup_busy` / `public_origin_locked` / `inbound_unsupported` / `inbound_v2_unsupported` / `unlimited_unsupported` / `exit_unsupported` / `routing_unsupported` / `core_unsupported` / `firewall_unsupported` / `sni_probe_unsupported` / `telemetry_unsupported` / `agent_update_unsupported` / `agent_update_unavailable`）、`415`、`429 rate_limit`、`502`/`503`（上游探针/更新服务不可用或未启用）。

## 车友、车位与线路

| 方法与路径 | 参数与语义 |
| --- | --- |
| `GET`、`POST /members` / `PATCH`、`DELETE /members/{id}` | 列表按昵称、ID 排序（允许重名）；创建/更新支持 `nickname`、可选 `note`；删除退役名下全部车位并作废订阅与查询链接 |
| `GET`、`POST /routes` | 列表含端点与同步摘要；创建需 `groupId`、`nodeId`、`inboundTag`（同节点标签唯一） |
| `PATCH`、`DELETE /routes/{id}` | `PATCH` 仅改组保留端点与原入站；换服务器或入站标签生成新 ID、退役旧线路、撤权并排队删除原入站；`DELETE` 退役线路、解除主备/待生效绑定并排队删除对应入站 |
| `POST /routes/{id}/relocate`、`GET /routes/relocations/{opId}`、`POST /routes/relocations/{opId}/retry-sync` | 线路归属与入站标识两阶段直接同步：前置校验两端在线/空闲/能力，先向原服务器删除旧入站并等待确认，再将最新入站配置自动同步至目标服务器并等待确认；全程返回阶段状态与结构化错误码 `RD-RM-*`，原入站超时/离线（`RD-RM-203`/`204`）与阶段 2 失败（`RD-RM-301`–`306`）均支持调用 `retry-sync` 恢复或重试 |
| `POST /members/{id}/group-routes` | 原子批量管理某车友在指定分组下的线路车位：支持一次性勾选多条同组线路开通并下发授权（`addRouteIds`）及批量移除退役旧车位（`removeSeatIds`）；同车友重复占用同一线路（含单车位分配 `POST /seats/{id}/assignments`）统一返回 `409 route_already_assigned` |
| `GET /seats` / `GET /seats/{id}` / `GET /seats/{id}/history` | 列表（支持 `?memberId=`）、详情（含 `defaultQuotaBytes`、`resetDay`、`ipBlockUntil`、`syncState`、`lastSampled`、`review`、`reasons`）及倒序已落账周期与 `changes` 调额明细 |
| `POST /seats` | `memberId`、`groupId`、`quotaBytes`（`0` 为不限流量）、`expiresAt`（`0` 为永不过期）、可选 `ipLimit`，原子创建车位/开通期/首期账本 |
| `PATCH`、`DELETE /seats/{id}` | `PATCH` 换绑 `memberId`/`groupId` 并排队撤权，保留车位 ID、期限与账本；`DELETE` 退役单个车位并保留车友与历史账本 |
| `POST /seats/{id}/renewals` | `expectedExpiresAt` + 新的绝对 `expiresAt`（`0` 切为永不过期；未到期延长，到期重开） |
| `PUT /seats/{id}/pause` | `{"paused": true|false}` |
| `PUT /seats/{id}/quota` | `startsAt`、`expectedBytes`、`quotaBytes`（仅调整当期额度，`0` 表示当期不限） |
| `PUT /seats/{id}/default-quota` | `{"quotaBytes": ...}`（仅影响未来重置周期，`0` 表示不限） |
| `PUT /seats/{id}/reset-day` | `{"dayOfMonth": 1..31}`（设置每月 UTC+8 流量重置日，短月取月末） |
| `PUT /seats/{id}/ip-limit` | `{"ipLimit": 3}` 或 `null` 清除，同步下发托管策略 |
| `POST /seats/{id}/assignments` / `PUT /assignments/{id}/backup` | 创建待生效分配（`routeId`、`exitPolicy`、可选 `backupRouteId`）；单独修改或清除备用线路不触发切换 |
| `DELETE /proposals/{id}` / `POST /proposals/{id}/simulate-confirm` / `DELETE /assignments/{id}` | 取消待确认项；仅本地演示节点可模拟确认；结束当前分配并保留历史 |

- **限制与同步状态**：`reasons` 同时列出全部生效限制：`paused`、`expired`、`ip_blocked`、`exhausted`、`unassigned`；全空时 `effectiveRouteId` 为当前主线 ID。限量车位 `remainingBytes = max(0, quotaBytes - uploadBytes - downloadBytes - carried)`。托管车位 `syncState` 为空或 `pending`/`failed`/`applied`/`revoking`/`resubmit`。
- **不限席位兼容（`unlimited-v1`）**：向未声明 `unlimited-v1` 的旧节点分配不限流量或无限期车位，或在已有分配位于旧节点时将车位改为 `quotaBytes = 0` / `expiresAt = 0`，均返回 `409 unlimited_unsupported`。
- **删除入站约束**：删除或换绑线路时，若原服务器未声明 `inbound-v1` 则仅撤权归档；正在发布返回 `409 route_publishing`，同节点有其他发布或核心任务返回 `409 node_busy`；移除整台服务器不排队删除入站。

## 浏览器登录与机主账号管理

浏览器请求须同源并带 `X-Raydeck: console`，会话 Cookie 为 `HttpOnly; SameSite=Strict; Path=/api/`，固定 8 小时有效；重新登录、退出（`DELETE /api/session`）或主控重启均作废旧会话，连续 5 次认证失败限流 1 分钟（`429`）。

1. `GET /api/session` 验活（204/401）；未登录时 `GET /api/session/setup` 查询 `initialized`。
2. 首次初始化：`POST /api/session/setup` 提交 `local/setup.token` 中的 24 小时一次性令牌换取 Base32 密钥与 10 分钟设置 Cookie，再调用 `POST /api/session/setup/bind` 提交 `username`（1–64 字符）、`password`（12–128 字符）、六位 TOTP `code` 完成绑定并删除令牌。
3. 常规登录：`POST /api/session` 提交 `username`、`password` 及 `code`（若已关闭 TOTP 则跳过 `code`）。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /owner` | 返回当前机主 `username` 与 `totpEnabled` |
| `PUT /owner/username` / `PUT /owner/password` | 修改用户名，或校验 `currentPassword` 后更新 `newPassword`（12–128 字符） |
| `POST /owner/totp/begin` / `POST /owner/totp/confirm` / `DELETE /owner/totp` | 生成新 Base32 密钥、提交六位 `code` 启用/重绑或关闭两步验证 |

## 服务器管理、接入与配置发布

### 节点列表与详情

- **`GET /api/nodes`**（鉴权，返回全部节点基础状态与能力矩阵）：
  - **身份与元信息**：`id`、`certificateId`、`region`、`regionManual`、`role`（`edge`/`exit`/`both`）、`publicIps`、`localIps`、`agentVersion`
  - **连接与协议**：`major`、`minor`、`lastSeen`、`status`（`online`/`offline`/`incompatible`/`waiting`）、`waiting`
  - **能力标记**：`managed`、`publisher`、`inboundV2Capable`、`routingCapable`、`coreCapable`、`exitCapable`、`firewallCapable`、`firewallWhitelistCapable`、`sniProbeCapable`、`telemetryCapable`、`agentUpdateCapable`
  - **状态摘要**：`firewallState`、`firewallConflicts`、`agentUpdateState`（`pending`/`updating`/`restarting`/`succeeded`/`failed`）、`agentUpdateTarget`、`agentUpdateError`、`agentUpdateAt`
- **`GET /nodes/{id}/detail`**：同一只读事务返回服务器详情（空列表为 `[]`，不含出口/落地的 `credential` 或 `configJson`），除上述节点字段外包含：
  - `inbounds`：按 `groupId`、`inboundTag` 排序，含端点参数、`activeSeats`、`backupSeats`（去重计入待生效）、最新 `publishState`/`publishVersion`/`portError` 与最近已应用的 `listen`/`serverPort`。
  - `outbounds`：期望出口（`source` 为 `builtin`/`managed`/`external`），关联实时探测 `probed`、`reachable`、`latencyMs`、`checkedAt`、`error` 及可选统计（`loss`、`samples`、`txBps`、`rxBps`）。
  - `hostedExits`：本机托管落地列表，含多 IP、白名单配置、`effectiveWhitelistIps`、`syncState` 与 `deployedEdgeIds`。
  - `routing`：`routingCapable`、`defaultOutboundCapable`、`syncState`、`releaseVersion`、`reportedAt`、`probePending`、`lastError`、`defaultOutbound`、`defaultOutboundActive`、`defaultOutboundSkipReason` 与期望 `rules`。
  - `firewall`：`capable`、`state`、`reportedAt`、`error`、`managedPorts`、`whitelistedPorts` 与 `conflicts`（含 `takeoverPending`）。
  - `members`：按 `main`/`pending`/`backup`、昵称、组、标签排序的绑定车位摘要（与主绑/待生效重合的备用项省略）。

### 节点登记、配置发布与多协议入站

| 方法与路径 | 说明 |
| --- | --- |
| `POST /nodes` / `DELETE /nodes/{id}/registration` / `POST /nodes/{id}/invitation` | 预登记节点 ID（1–64 位字母/数字/`.`/`_`/`-`，首字符字母或数字）、取消等待中登记、生成 10 分钟一次性安装凭据（需 `RAYDECK_AGENT_ORIGIN`） |
| `PATCH /nodes/{id}` | 修改 `id`（同步引用、保留原证书 CN、作废未用邀请）、`region`、`role`；`region` 传非空值锁定、空串清空解锁、省略保留原状态 |
| `DELETE /nodes/{id}` | 移除已接入服务器；请求体显式确认关联 `routes`/`exits`/`bindings`（`main:`/`pending:`/`backup:`）与 `settle`（丢机结算），原子解除绑定、写 `deleted_nodes` 阻断重连并将受影响规则改为 `block`；关联变化或节点繁忙返回 409 |
| `POST /crypto/vlessenc` | 可选 `{"mode":"mlkem768"|"x25519"}`（默认 `mlkem768`），生成成对的 VLESS 原生 `encryption`/`decryption`（响应带 `Cache-Control: no-store`） |
| `GET`、`PUT /routes/{id}/endpoint` | 读取/同步多协议订阅端点与入站参数。`GET` 返回 `inboundV2Capable`、`version`、`state`、`portError`、`nodeBusy`、`listen`、`serverPort` 及端点字段；`PUT` 须带 `version`，支持基础字段与 `inbound-v2` 扩展（`protocol`、`vlessEncryption`/`vlessDecryption`、`tlsCertMode`/`tlsCertFile`/`tlsKeyFile`/`tlsInsecure`、`grpc*`、`ssMethod`/`ssServerKey`、`hy*`、`privateKey`），节点未支持 v2 返回 `409 inbound_v2_unsupported`，繁忙返回 `409 node_busy` |
| `GET`、`POST /nodes/{id}/config` | 读取最新/已应用配置正文，或带 `version` 提交完整 JSON（≤ 256 KiB）排队发布 |

## 托管落地、全局出口与有序路由

`GET /nodes/{id}/routing` 的 `liveOutbounds[]` 与 `GET /nodes/{id}/detail` 的 `outbounds[]` 共享可选遥测字段：`loss`（最近 ≤ 20 次 TCP 失败率 %，一位小数）、`samples`（1–20，无 TCP 探测省略）、`txBps`（前置→落地 B/s）、`rxBps`（落地→前置 B/s）。

| 方法与路径 | 说明 |
| --- | --- |
| `GET`、`POST /exits` / `PUT`、`DELETE /exits/{id}` | 托管落地管理（多 IP 绑定 `listenIp`/`outboundIpv4`/`outboundIpv6` 与白名单 `whitelistEnabled`/`whitelistMode`/`whitelistExtraIps`），自动同步全局出口、向空闲 `exit-v1` 落地机排队配置并唤醒 UFW 白名单；删除时关联规则退回 `block` |
| `POST /nodes/{id}/exits/sync` | 手动排队同步托管落地配置（未协商返回 `409 exit_unsupported`，繁忙返回 `409 node_busy`） |
| `GET`、`POST /outbounds` / `PUT`、`DELETE /outbounds/{id}` | 全局出口增删改（`tag` 匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$`，保留 `direct`/`block`/`api`；`configJson` 按 Xray 26.12 扁平格式保存）；托管出口禁止直接改本体或删除 |
| `PUT /outbounds/{id}/nodes` / `POST /outbounds/reorder` | 更新指定出口的部署线路机列表（托管与外部出口通用，自动唤醒同步）；按 `outboundIds` 重排展示与生成顺序 |
| `GET`、`POST /routing-rules` / `PUT`、`DELETE /routing-rules/{id}` / `POST /routing-rules/reorder` | 按 `(priority, id)` 管理有序分流规则（支持 `domains`/`ips`/`ports`/`network`/`protocols`/`inboundTags`/`nodeIds`/`memberIds`/`autoAttachOutbound`）及按 `ruleIds` 重排 |
| 节点路由能力 | `defaultOutboundCapable` 表示节点已协商 `routing-default-outbound-v1`。编译结果含 `default-outbound` 且节点缺少该能力时，`syncState` 为 `unsupported`，单机同步返回 `409 routing_default_outbound_unsupported`，全量同步将节点列入 `skipped`。默认出口为 `direct` 时只需原有路由发布能力。 |
| `GET /routing/nodes` / `GET /nodes/{id}/routing` / `PUT /nodes/{id}/routing/default-outbound` / `POST /nodes/{id}/routing/sync` / `POST /routing/sync-all` / `POST /nodes/{id}/routing/probe` | 查询节点路由同步与探测状态（含 `defaultOutbound`/`defaultOutboundActive`/`defaultOutboundSkipReason`）、设置节点默认兜底出口（`outboundTag` 为 `direct`/`block` 或已存在出口标签，可选 `autoAttachOutbound` 自动部署到本机，删除对应出口时自动回退为 `block`）、单机/全量同步空闲变更节点，或唤醒节点立即探测外部出口 TCP 连通性（返回 204） |

## 手动迁移

- `POST /transfers`：提交 1–128 条切换请求（`request`、`source`、`route`、`exit`），按 `request` 幂等。
- `GET /transfers`：倒序返回迁移任务（`pending`/`failed`/`canceled`/`revoking`/`settled`/`lost`）。
- `POST /transfers/{request}/lost`：二次提交 `source` 确认原机永久丢失，按最后快照结算并停止旧分配入账。

## 统一订阅、模板与公开接口

- `GET /links`：列出各车友 `memberId`、`initialized`、`fetched`、`publicOrigin`（不返回令牌）。
- `POST /members/{id}/links`：首次生成或取回 `subscription`/`lookup` 链接，`reset` 支持独立轮换（UI 收拢为统一订阅入口，API 仍兼容独立轮换 `lookup`）。
- `GET /members/{id}/preview`：返回当前生效节点的逐行通用多协议 URI（不更新 `fetched`）。
- `GET`、`PUT`、`DELETE /subscriptions/template`：读写自定义 Mihomo YAML 模板或恢复内置默认模板（国内域名与 IP 直连）。
- `GET`、`PUT`、`DELETE /subscriptions/node-name-template`：读写订阅节点名称模板或恢复默认。`GET` 返回 `template`、`defaultTemplate`（`{flag} {inbound}`）、`isDefault` 与可用 `variables` 列表（`{flag}`、`{inbound}`、`{group}`、`{region}`、`{node}`、`{protocol}`、`{transport}`）；`PUT` 提交 `{"template":"..."}`（≤ 128 字符、禁控制字符与未知变量；空串或默认模板自动恢复默认并返回最新视图）；`DELETE` 恢复默认并返回 `204`。

公开订阅端口（开发默认 `127.0.0.1:18081`）仅支持 `GET`/`HEAD`；查库前按 IP 每分钟限流 120 次（最多追踪 4096 IP，超限 429，无效令牌 404），仅信任回环反代覆盖的 `X-Real-IP`：

- **`/sub/{subscription}`**：
  - 浏览器 HTML：展示宽屏硬件质感车友门户（车位流量、脱敏探针/三网回程、生效落地拓扑、车位自由搭配订阅链接/二维码与按需单节点导出，不计 `fetched`）。
  - `format=telemetry`：门户静默轮询用脱敏 JSON（仅含 `nodeExportable`/`nodeProtocol`，不含凭据；共享探针 15 秒冷却 / 2 分钟快照上限 / 5 分钟 Ping 回退上限，不计 `fetched`）。
  - `format=node&seat=<seatId>`（兼容 `format=node&group=<group>`）：按需校验当前生效分配并返回单个节点导出 JSON（`{"id","group","protocol","uri"}`，失效/撤权或参数无效返回 404，不计 `fetched`）。
  - `format=vless`（仅 VLESS）、`format=base64`（Base64 通用订阅）、`format=mihomo`（或 Clash/Mihomo/Stash/FlClash/Meta UA 返回 Mihomo YAML）、`raw=1` 或其余非浏览器客户端返回逐行通用多协议 URI，附 `Profile-Title`、`Profile-Web-Page-Url` 与 `Subscription-Userinfo`。
  - **自由搭配车位（可选 `group` / `seat` 重复参数）**：任意订阅输出格式及 `/mihomo/{subscription}` 均可追加一个或多个 `group=<车位组>` 或 `seat=<车位ID>`（如 `?group=HK&group=US` 或同组多车位精确筛选 `?seat=<id1>&seat=<id2>`）仅订阅当前车友名下选定车位；`Subscription-Userinfo` 同步按所选车位汇总；显式传空参数返回 404。
  - **订阅节点名称**：默认固定为 `<国旗> <线路入站标识>`（即 `{flag} {inbound}`，按服务器地区识别国旗，未配置或无法识别地区时自动省略国旗仅保留 `<线路入站标识>`）；支持通过 `/subscriptions/node-name-template` 自定义名称模板（自动清理空变量相邻的多余分隔符与空括号；结果为空时回退入站标识/车位组名；同订阅存在重名节点时自动追加车位组名消歧）。
- **`/mihomo/{subscription}`**：固定返回 Mihomo YAML（同样支持重复 `group=<车位组>` 参数筛选车位）。
- **`/lookup/{lookup}`**：浏览器返回无订阅地址与无单节点导出的免登录查询页；`format=telemetry` 返回同款脱敏 JSON；`format=node` 固定返回 404；其余非浏览器请求仅返回轻量 JSON 账单数组（不含探针与拓扑）。

> 脱敏边界：公开页与 `format=telemetry` 仅展示地区、在线态、CPU/内存/瞬时吞吐、三网延迟与回程等级、已确认对当前车友生效的落地友好名/地区/链路延迟与丢包及已发布规则名；屏蔽节点 ID、证书 CN、出口标签、域名/真实 IP/端口、凭据、备用线路、未发布草稿、整机月流量及他人规则。

## 核心管理、自更新、SNI 筛选与防火墙接管

| 方法与路径 | 说明 |
| --- | --- |
| `GET /core/nodes` / `GET /core/releases` | 查看各节点 `CoreStatus`/`latestJob` 摘要；获取最近 10 个官方 Xray Release（缓存 10 分钟，上游异常仍返回 200 附 `error`） |
| `POST /nodes/{id}/core/jobs` / `GET /nodes/{id}/core/jobs` / `GET /core/jobs/{jobId}` | 创建核心任务（`inspect`/`restart_xray`/`upgrade_xray`/`update_geodata`/`fetch_config`/`fetch_logs`，变更类互斥）；查询最近 20 条或单条详情（日志 ≤ 32 KiB、配置 ≤ 256 KiB、诊断 ≤ 1536 B） |
| `PUT /settings/agent-auto-update` / `POST /nodes/{id}/agent-update` / `POST /nodes/agent-update` | 开关全局 Agent 自动更新（默认开）；单机或批量排队升级至主控当前正式版本（非正式标签返回 `409 agent_update_unavailable`，未支持返回 `409 agent_update_unsupported`，批量返回 `{"queued":[],"skipped":[]}` 并跳过 5 分钟内更新中节点） |
| `GET /nodes/{id}/sni-candidates` / `POST /nodes/{id}/sni-candidates/probe` | 读取 SNI 筛选缓存或触发后台筛选（未协商返回 `409 sni_probe_unsupported`，可与发布/核心任务并行，不改入站） |
| `POST /nodes/{id}/firewall/takeover` | 提交 1–64 个冲突端口（`port`/`protocol`/`rule`/`comment`，原样带回当前冲突指纹，不传 `takeoverPending`）批准 UFW 接管；已托管项幂等跳过，指纹变化整批返回 `409 stale`，未协商返回 `409 firewall_unsupported` |

## 运维、探针、统计、热备与主控更新

| 方法与路径 | 说明 |
| --- | --- |
| `GET /system` | 返回 `agentAutoUpdate`、`revision`、`ownerUsername`、`publicOrigin`、`publicOriginSource`（`env`/`database`/`unset`）、`publicOriginEditable`、`adminListen`、`publicListen`、`agentMode`（`disabled`/`local`/`direct`/`websocket`）、`agentOrigin`、`agentListen`、`backupDir`、`monitorConfigured`、`enrollmentEnabled`、`serverTime` |
| `PUT /settings/public-origin` | 提交 `{"origin":"https://sub.example.com","currentPassword":"…","code":"123456"}`（空串清除）；仅 `env` 锁定时返回 `409 public_origin_locked`，密码/动态码错误返回 401，仅影响订阅与查量 |
| `GET`、`PUT /settings/carrier-trace-targets` | 读取或整体替换六槽三网回程目标（`targets` 省略或空串恢复默认，`{}` 恢复全部默认，可选 `reprobe: true` 为所有 `telemetry-v1` 节点排队重探）；默认目标表与校验规则见 [节点通信契约](README.md#三网回程探测telemetry-v1) |
| `GET /carrier-routes` / `POST /nodes/{id}/carrier-routes/probe` | 查看各节点最新三网回程缓存，或触发单节点重探（未协商返回 `409 telemetry_unsupported`） |
| `GET /monitor` | 只读代理 `RAYDECK_MONITOR_ORIGIN` 的 `/api/nodes`（超时 3 秒、上限 1 MiB，禁重定向与凭据转发），含网卡实时速率 `net_rx`/`net_tx`（B/s）及在线节点延迟 `pings[]`（含最近 10 点 `history`，进程内最多 2 并发、单次 2.5 秒/512 KiB、整批预算 3 秒、缓存 30 秒） |
| `GET /stats/summary` / `GET /stats/trend` | 当期汇总指标与按 UTC+8 周期起始月聚合的历史趋势（`months` 1–120，默认 12） |
| `GET /imports` / `POST /imports/{id}/confirm` | 查看 3x-ui 暂存候选、冲突与外部引用；确认创建暂停车位 |
| `GET /audit` / `GET /reviews` / `GET`、`POST /settlements` | 倒序审计（每次 ≤ 100 条，支持 `action`/`target`/`before`）、待核对异常读数列表与非负增量补账结算 |
| `GET /update?cached` / `GET /update?check` / `GET /update` / `POST /update` | 读取 15 分钟缓存（零开销，含 `releaseUrl` 与截断至 2000 字的 `releaseNotes`）、立即刷新、轮询安装状态（`running`/`ready`/`stale`/`failed`/`rollback`/`unavailable`），或提交 `{"target":"<tag|commit>"}` 触发校验更新（重启后以响应头 `X-Raydeck-Revision` 核对） |
| `GET`、`POST /backups` / `PUT /backups/settings` / `GET /backups/{name}/download` / `DELETE /backups/{name}` | 查看备份目录/调度/归档列表；立即执行 `VACUUM INTO` 热备并按 `maxKeep`（1–50）轮转及更新 `SHA256SUMS` 与 `latest.tar.gz`（并发返回 `409 backup_busy`）；调整策略（`enabled`、`interval`：`6h`/`12h`/`daily`/`weekly`、`hour`/`minute`/`weekday`、`maxKeep`、`includeAgentCA`）；流式下载（带 `X-Backup-SHA256`）或删除归档 |
