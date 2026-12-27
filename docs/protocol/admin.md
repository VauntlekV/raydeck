# 管理与公开 API

[一键安装](../operations/publication.md#主控首次部署与更新)默认随机分配回环端口，下文示例使用开发默认值。主控管理入口监听 `http://127.0.0.1:18080/api/admin`（及 `GET /api/nodes`），仅限本机或 SSH 隧道访问，严禁公网暴露或普通反代。公开订阅与自助查询单独监听 `http://127.0.0.1:18081`。

主控每次启动自动轮换 `local/admin.token`（权限 `0600`），供自动化脚本使用 `Authorization: Bearer <token>` 调用，与浏览器机主会话互不通用。请勿将令牌写入 URL、日志或前端构建产物：

```sh
raydeck_admin() {
    printf 'Authorization: Bearer %s\n' "$(cat local/admin.token)" |
        curl --fail-with-body -sS -H @- "http://127.0.0.1:18080/api/admin$1" "${@:2}"
}
raydeck_admin /members
raydeck_admin /seats
```

## 通用约定

除明确注明外，以下路径均相对 `/api/admin`：创建返回 `201` + `{"id":"…"}`，读取返回 `200`，变更成功返回 `204`。常规 JSON 请求体上限 **16 KiB** 且拒绝未知字段（特殊例外：节点完整配置 `POST /nodes/{id}/config` 上限 256 KiB，自定义订阅模板 `PUT /subscriptions/template` 允许完整 YAML 文本）。时间均为 Unix 毫秒，流量均为非负原始字节。

错误码：`400 invalid_input`、`401`（未登录或凭据错误）、`404 not_found`、`409`（`stale` / `constraint` / `node_busy` / `route_publishing` / `inbound_unsupported` / `routing_unsupported` / `core_unsupported`）、`415`（媒体类型错误）、`429 rate_limit`、`502`/`503`（上游探针/更新服务不可用或功能未启用）。

## 车友、车位与线路

| 方法与路径 | 参数与语义 |
| --- | --- |
| `GET /members` | 按昵称、ID 排序的车友数组（含 `note` 备注），允许重名 |
| `POST /members` / `PATCH /members/{id}` | `nickname`，可选 `note` |
| `DELETE /members/{id}` | 删除车友及名下全部车位，作废订阅与查询链接，退役留账 |
| `GET /routes` | 线路数组（含 `host`、`port`、端点与同步摘要） |
| `POST /routes` | `groupId`、`nodeId`、`inboundTag`（同节点入站标签唯一） |
| `PATCH /routes/{id}` | 修改 `nodeId`、`groupId`、`inboundTag`；仅改组保留端点，换服务器或入站标签生成新 ID 并退役旧线路，自动解除原绑定、撤权并排队删除原入站。仅改组保留原入站 |
| `DELETE /routes/{id}` | 退役线路、解除主备及待生效绑定并向原节点撤权，排队删除对应 Xray 入站以释放端口 |
| `GET /seats` / `GET /seats/{id}` | 列表（支持 `?memberId=`）或详情；含 `defaultQuotaBytes`、`resetDay`、`ipBlockUntil`、`syncState`、`lastSampled`、`review` 与 `reasons` |
| `GET /seats/{id}/history` | 按 `startsAt` 倒序返回已落账周期与 `changes` 调额明细 |
| `POST /seats` | `memberId`、`groupId`、`quotaBytes`、`expiresAt`，可选 `ipLimit`，原子建车位/开通期/首期账本 |
| `PATCH /seats/{id}` | 修改 `memberId`、`groupId`；自动结束旧授权并排队撤权，保留车位 ID、期限与账本 |
| `DELETE /seats/{id}` | 退役单个车位，结束分配并排队撤权，保留车友与历史账本 |
| `POST /seats/{id}/renewals` | `expectedExpiresAt` + 新的绝对 `expiresAt`（未到期延长，到期重开） |
| `PUT /seats/{id}/pause` | `{"paused": true|false}` |
| `PUT /seats/{id}/quota` | `startsAt`、`expectedBytes`、`quotaBytes`（仅调整当期额度） |
| `PUT /seats/{id}/default-quota` | `{"quotaBytes": ...}`（仅影响未来重置周期） |
| `PUT /seats/{id}/reset-day` | `{"resetDay": 1..31}` 或 `null` 恢复按开通日重置 |
| `PUT /seats/{id}/ip-limit` | `{"ipLimit": 3}` 或 `null` 清除，同步下发托管策略 |
| `POST /seats/{id}/assignments` | `routeId`、`exitPolicy`，可选 `backupRouteId`（创建待生效申请） |
| `PUT /assignments/{id}/backup` | `{"backupRouteId": "..."}` 或 `null` 清除，不触发切换 |
| `DELETE /proposals/{id}` / `POST /proposals/{id}/simulate-confirm` | 取消待确认项；本地演示节点可模拟确认（托管节点拒绝） |
| `DELETE /assignments/{id}` | 结束当前分配并取消待确认项，保留车位与历史 |

### 车位状态与托管同步语义

- 删除或换绑线路时，原服务器未声明 `inbound-v1` 则仅撤权、归档。已启用入站同步的服务器离线时任务等待重连，旧 Agent 需升级到支持 `inbound-remove-v1` 的版本。当前线路正在发布返回 `409 route_publishing`，原机有其他待发布配置或未完成核心任务返回 `409 node_busy`。移除整台服务器不排队删除入站。
- `reasons` 同时列出全部生效限制：`paused`、`expired`、`ip_blocked`（协议 1.4 同步）、`exhausted`、`unassigned`；全空时 `effectiveRouteId` 为当前主线 ID。
- `remainingBytes = max(0, quotaBytes - uploadBytes - downloadBytes - carriedBytes)`。
- 托管车位 `syncState` 取值为空或 `pending` / `failed` / `applied` / `revoking` / `resubmit`。

## 浏览器登录与机主账号管理

浏览器请求须同源并带 `X-Raydeck: console`，会话 Cookie 为 `HttpOnly; SameSite=Strict; Path=/api/`，固定 8 小时有效；重新登录、退出（`DELETE /api/session`）或主控重启均使旧会话失效，连续 5 次认证失败限流 1 分钟（`429`）。

1. `GET /api/session` 验证当前会话（204 / 401）；未登录时 `GET /api/session/setup` 查询 `initialized`。
2. 首次初始化：`POST /api/session/setup` 提交 `{"token":"…"}`，使用 `local/setup.token` 中 24 小时有效的随机令牌获取 Base32 密钥与 10 分钟临时设置 Cookie，随后 `POST /api/session/setup/bind` 提交 `username`（1–64 字符）、`password`（12–128 字符）、六位 TOTP `code` 完成绑定并删除令牌，永久关闭首次入口。
3. 常规登录：`POST /api/session` 提交 `username`、`password` 及 `code`；若机主已在系统设置中关闭 TOTP（`totpEnabled: false`），则不再校验 `code`（详见 `internal/controller/admin/owner.go`）。

已登录机主可通过以下接口管理账号与两步验证（路径相对 `/api/admin`）：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /owner` | 返回当前机主 `username` 与 `totpEnabled` |
| `PUT /owner/username` | 修改登录用户名 `{"username":"..."}` |
| `PUT /owner/password` | 校验 `currentPassword` 后更新 `newPassword`（12–128 字符） |
| `POST /owner/totp/begin` | 生成待确认的新 Base32 TOTP `secret` |
| `POST /owner/totp/confirm` | 提交六位 `code` 启用或完成重新绑定 TOTP |
| `DELETE /owner/totp` | 关闭两步验证（此后登录仅需账号与密码） |

## 服务器管理、接入与配置发布

- `GET /api/nodes`（鉴权）：返回服务器列表，含 `id`、`certificateId`、`region`、`regionManual`（手动锁定时为 `true`，缺省为 `false`）、`role`（`edge`/`exit`/`both`）、`publicIps`、`localIps`、`major`、`minor`、`lastSeen`、`status`、`waiting`、`managed`、`publisher`、`routingCapable`、`coreCapable`、`exitCapable`、`firewallWhitelistCapable`。
- `GET /nodes/{id}/detail` 在同一个只读事务中返回服务器详情。基础字段及状态判定同 `GET /api/nodes`，不存在时返回 `404 not_found`。列表为空时返回 `[]`，响应不含出口或落地的 `credential`、`configJson`。
  - `inbounds` 按 `groupId`、`inboundTag` 排序，含线路 ID、端点参数、当前主绑和备用车位数 `activeSeats`、`backupSeats`。备用计入待生效分配，同一车位按线路去重。`publishState`、`publishVersion`、`portError` 取该入站最新发布，`listen`、`serverPort` 取最近已应用版本。
  - `outbounds` 列出期望出口，`source` 为 `builtin`、`managed` 或 `external`。托管出口含 `managedExitId`、`exitNodeId`。按 `tag` 关联实时探测，`probed` 为 `true` 时可查看 `reachable`、`latencyMs`、`checkedAt` 和可选 `error`，以及下文 `OutboundProbe` 的四个可选统计字段。
  - `hostedExits` 按 `tag` 列出本机托管落地，含 `listenIp`、`outboundIpv4`、`outboundIpv6`、`whitelistEnabled`、`whitelistMode`、`whitelistExtraIps`、`effectiveWhitelistIps`、`syncState` 及按节点 ID 排序的 `deployedEdgeIds`。
  - `routing` 含 `routingCapable`、`syncState`、`releaseVersion`、`reportedAt`、`probePending`、`lastError` 和 `rules`，规则内容同节点分流接口的 `desiredRules`。
  - `members` 按绑定类型 `main`、`pending`、`backup` 依次排列，再按昵称、线路组、入站标签排序。每条含车友、备注、车位、线路、出口策略、同步状态、暂停及不可用原因、配额、剩余量、上下行用量和到期时间。同一车位同一线路的备用绑定只列一次，与主绑或待生效绑定重合时省略备用项。
- `POST /api/admin/nodes`：预登记节点 ID（1–64 位字母/数字/`.`/`_`/`-`，首字符字母或数字）；`DELETE /nodes/{id}/registration` 取消等待中登记；`POST /nodes/{id}/invitation` 生成 10 分钟一次性安装凭据（需配置 `RAYDECK_AGENT_ORIGIN`）。
- `POST /nodes` 与 `PATCH /nodes/{id}` 的可选 `region` 禁止控制字符，去除首尾空白后最多 64 个 Unicode 码点。非空值锁定地区，空字符串或纯空格清空并解锁，下一次有效握手可自动填充。省略字段保留原值和锁定状态。仅修改角色或名称时请省略该字段，回传原有非空值也会锁定。
- `PATCH /nodes/{id}`：修改服务器 `id`（同步更新引用、保留原证书身份、作废未使用邀请）、`region`、`role`。
- `DELETE /nodes/{id}`：移除已接入服务器；请求体显式确认关联的 `routes`、`exits`、`bindings`（`main:`/`pending:`/`backup:`）与 `settle`（永久丢机结算），原子解除绑定、保留账本、写入 `deleted_nodes` 阻止重连，受影响路由规则改为 `block`；关联变化或存在运行中发布/核心任务时返回 409。
- `GET/PUT /routes/{id}/endpoint`：管理订阅端点与入站同步（`host`、`port`、`sni`、`publicKey`、`shortId`、`transport`、`clientFlow`、`xPath`、`xHost`、`xMode`、`listen`、`serverPort`、可选新 `privateKey`）；`GET` 在同节点另有待发布配置或未完成核心任务时返回 `nodeBusy: true`，当前线路自身的待发布状态由 `state` 表示。`PUT` 需带 `version`，节点繁忙时返回 `409 node_busy`，入队后轮询至 `applied` 或 `failed`（含 `portError`）。
- `GET/POST /nodes/{id}/config`：读取最新与已应用版本及完整配置正文，或提交带 `version` 的完整 JSON（≤ 256 KiB）排队发布。

### Reality SNI 候选筛选

`GET /api/nodes` 的 `sniProbeCapable` 表示最近握手是否已协商 `sni-probe-v1`。以下两个接口在节点不存在时均返回 `404 not_found`。

- `GET /api/admin/nodes/{id}/sni-candidates` 仅读取缓存，返回 `nodeId`、`capable`、`probePending` 及[最近一次筛选结果](README.md#reality-sni-候选筛选协议-14-可选扩展)。无结果时 `probedAt`、`tested` 为 0，`region`、`error` 为空字符串，`candidates` 为 `[]`。仅当节点支持且请求时间晚于最近结果时 `probePending` 为真。
- `POST /api/admin/nodes/{id}/sni-candidates/probe` 无需请求体。未协商返回 `409 sni_probe_unsupported`。已有待处理请求时复用其时间，否则主控以当前 Unix 毫秒和 `probedAt + 1` 的较大值记录请求，提交后唤醒长轮询并返回 204。请求可与入站发布、核心任务并行，结果通过上述 GET 查询。筛选不会改动当前配置。

### UFW 规则接管

`GET /api/nodes` 增加 `firewallCapable`、`firewallWhitelistCapable`、`firewallState`、`firewallConflicts`。`GET /api/admin/nodes/{id}/detail` 的 `firewall` 包含 `capable`、`state`、`reportedAt`、`error`、`managedPorts`、`whitelistedPorts` 和 `conflicts`。尚无报告时状态为空字符串、时间为 0、列表为 `[]`。端口项含 `port` 和 `protocol`，白名单端口项含 `port`、`protocol`、可选 `listenIp` 和实际生效的 `sources` 列表，冲突项另含 `comment`、`rule` 和布尔值 `takeoverPending`。能力以最近一次握手为准，状态为最近一次报告。

管理员调用 `POST /api/admin/nodes/{id}/firewall/takeover`，提交 `{"ports":[{"port":443,"protocol":"tcp","rule":"allow 443/tcp","comment":"xray"}]}`。只接受 1–64 个不重复的 TCP/UDP 端口，协议小写，端口范围 1–65535。请求须原样带回冲突项的 `rule` 和 `comment`，不传 `takeoverPending`。规则摘要非空，备注可为空，两者均不得包含控制字符，各最多 128 个码点。主控按端口、协议、摘要和备注逐项核对，已托管且无冲突的项幂等跳过。每次批准生成新 `requestId`，经 `firewallTakeovers` 下发，仅匹配当前指纹的授权显示为待处理。Agent 通过 `handledTakeoverIds` 确认处理或失效。整批成功记录 `firewall-takeover` 审计并唤醒长轮询，204 表示授权已保存，实际结果以节点后续报告为准。输入非法返回 `400 invalid_input`，节点不存在返回 `404 not_found`，未协商能力返回 `409 firewall_unsupported`，端口未知或指纹变化则整批返回 `409 stale`。

## 手动迁移

- `POST /transfers`：提交 1～128 条切换请求（`request`、`source`、`route`、`exit`），按 `request` 幂等。
- `GET /transfers`：按时间倒序返回迁移任务（`pending` / `failed` / `canceled` / `revoking` / `settled` / `lost`）。
- `POST /transfers/{request}/lost`：二次提交 `source` 确认原机永久丢失，按最后快照结算并停止旧分配入账。

## 托管落地、全局出口与有序路由

节点分流接口的 `liveOutbounds[]`（`OutboundProbe`）和 `GET /nodes/{id}/detail` 的 `outbounds[]` 共享以下可选字段。缺失表示没有可用数据，数值 0 表示已测得零值。

| 字段 | 含义 |
| --- | --- |
| `loss` | 最近最多 20 次 TCP 连接失败率，单位 %，保留一位小数 |
| `samples` | 当前窗口实际探测次数，1～20。内置及无 TCP 探测的出口省略此项和 `loss` |
| `txBps` | Xray 出站上行速率，前置到落地，B/s |
| `rxBps` | Xray 出站下行速率，落地到前置，B/s |

| 方法与路径 | 说明 |
| --- | --- |
| `GET`、`POST /exits` / `PUT`、`DELETE /exits/{id}` | 托管落地管理（支持多 IP 绑定 `listenIp`/`outboundIpv4`/`outboundIpv6` 与白名单配置 `whitelistEnabled`/`whitelistMode`/`whitelistExtraIps`，自动同步全局出口、向支持 `exit-v1` 的空闲落地机排队下发配置，并唤醒 UFW 白名单跟随；删除时关联规则退回 `block`） |
| `POST /nodes/{id}/exits/sync` | 手动为指定落地机排队同步托管落地配置（`exit-v1`），未协商返回 `409 exit_unsupported`，繁忙返回 `409 node_busy` |
| `GET`、`POST /outbounds` / `PUT`、`DELETE /outbounds/{id}` | 全局出口列表与增删改（`tag`、`name`、`protocol`、`address`、`port`、`configJson`、`remark`、`nodeIds`）；`configJson` 按 Xray 26.12 扁平出口格式保存，禁止记录正文；托管出口不支持通过 `PUT`/`DELETE /outbounds/{id}` 直接修改本体配置或删除 |
| `PUT /outbounds/{id}/nodes` | 仅更新指定出口的部署线路机列表（`nodeIds` 数组，托管与外部出口通用），提交后自动唤醒关联节点的配置与白名单同步（返回 204） |
| `POST /outbounds/reorder` | 提交 `outboundIds` 数组调整出口展示与生成顺序 |
| `GET`、`POST /routing-rules` / `PUT`、`DELETE /routing-rules/{id}` | 按 `(priority, id)` 管理有序分流规则（支持 `domains`、`ips`、`ports`、`network`、`protocols`、`inboundTags`、`nodeIds`、`memberIds`、`autoAttachOutbound`） |
| `POST /routing-rules/reorder` | 提交 `ruleIds` 数组重排优先级 1..N |
| `GET /routing/nodes` / `GET /nodes/{id}/routing` | 批量或单节点查看 `routingCapable`、`syncState`、`desiredHash`、`appliedHash`、`reportedAt`、`probePending`、期望与实时出口/规则 |
| `POST /nodes/{id}/routing/sync` / `POST /routing/sync-all` | 排队同步单节点或全部哈希变化且空闲的支持节点 |
| `POST /nodes/{id}/routing/probe` | 唤醒节点立即重读配置并探测外部出口 TCP 连通性（返回 204） |

`tag` 需匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$`（保留 `direct`、`block`、`api`）。

## 统一订阅、模板与公开接口

- `GET /links`：列出各车友 `memberId`、`initialized`、`fetched`、`publicOrigin`（不返回令牌）。
- `POST /members/{id}/links`：首次生成或取回 `subscription`/`lookup` 链接，`reset` 支持独立轮换 `subscription` 或 `lookup`（管理台 UI 已收拢为统一订阅入口与订阅轮换，后端 API 仍保留独立轮换 `lookup` 的兼容能力）。
- `GET /members/{id}/preview`：返回当前已发布生效节点的逐行通用订阅文本（支持多协议 URI，不更新 `fetched`）。
- `GET`、`PUT`、`DELETE /subscriptions/template`：读取、保存自定义 Mihomo YAML 模板或恢复内置默认模板（`internal/controller/admin/mihomo.yaml`，默认国内域名与 IP 直连）。

订阅和查量路由在查询前按 IP 每分钟限 120 次，最多记录 4096 个 IP，超限返回 429，令牌不存在或格式异常返回 404，内部故障返回 500（不泄露细节）。仅信任回环反代覆盖的 `X-Real-IP`，反代需关闭缓存、访问日志并删除 Cookie 和 Authorization。

公开订阅端口（开发默认 `127.0.0.1:18081`）仅支持 `GET`/`HEAD`：
- `/sub/{subscription}`：浏览器 HTML 展示车位流量、脱敏的所在服务器探针/三网回程、生效落地拓扑与三类订阅链接及本地二维码（不计 `fetched`）；`format=telemetry` 返回同页静默轮询用的脱敏 JSON（仅含 `nodeExportable` / `nodeProtocol` 等脱敏标识，不携带节点凭据；共享探针 15 秒冷却 / 2 分钟节点快照上限 / 5 分钟 Ping 历史回退上限，不计 `fetched`）；`format=node&group=<group>` 按需校验当前生效分配并返回对应单个节点的导出 JSON（`{"group","protocol","uri"}`，失效/撤权/未生效返回 404，不计 `fetched`）；`format=vless` 仅返回 VLESS 节点，`format=mihomo` 或 Clash/Mihomo/Stash/FlClash/Meta UA 返回 Mihomo YAML，`raw=1` 或其余非浏览器客户端返回逐行通用多协议 URI；订阅响应携带 `Profile-Title`、`Profile-Web-Page-Url` 与 `Subscription-Userinfo`。
- `/mihomo/{subscription}`：固定返回 Mihomo YAML。
- `/lookup/{lookup}`：浏览器返回 UTC+8 免登录查询页（含同款脱敏探针与落地拓扑，无订阅地址与单节点导出），`format=telemetry` 返回轮询用脱敏 JSON，`format=node` 固定返回 404，其余非浏览器请求仅返回轻量 JSON 账单数组（不含探针与拓扑，不触发路由编译）。

公开页与 `format=telemetry` 仅展示服务器地区、在线态、CPU/内存/瞬时吞吐、三网延迟与回程等级，以及经实态确认对当前车友生效的落地友好名、地区、链路延迟/丢包与已发布规则名；屏蔽节点 ID、证书 CN、出口标签、域名/真实 IP/端口、凭据、备用线路、未发布草稿规则名、整机月流量及他人规则（线路组名称本身作为公开车位标识展示，配置时应使用公开友好的名称）。

## Xray 核心管理（`core-v1`）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /core/nodes` | 各节点最新 `CoreStatus` 与 `latestJob` 摘要 |
| `GET /core/releases` | 最近 10 个官方 Xray Release（缓存 10 分钟，上游异常仍返回 200 附 `error`） |
| `POST /nodes/{id}/core/jobs` | 创建核心任务（`inspect`、`restart_xray`、`upgrade_xray`、`update_geodata`、`fetch_config`、`fetch_logs`）；变更类任务同节点互斥 |
| `GET /nodes/{id}/core/jobs` / `GET /core/jobs/{jobId}` | 查看最近 20 条或单条任务详情（含日志 ≤ 32 KiB、配置 ≤ 256 KiB 与自检末行诊断 ≤ 1536 B） |

## Agent 版本与更新

`GET /api/nodes` 和 `GET /api/admin/nodes/{id}/detail` 均返回布尔字段 `telemetryCapable`、`agentUpdateCapable`，字符串 `agentVersion`、`agentUpdateState`、`agentUpdateTarget`、`agentUpdateError` 以及 Unix 毫秒时间 `agentUpdateAt`。未上报的版本为空字符串，无任务时状态、目标和错误为空字符串，时间为 0。任务状态依次可为 `pending`、`updating`、`restarting`、`succeeded` 或 `failed`。

- `GET /api/admin/system` 返回 `agentAutoUpdate`，默认开启。`PUT /api/admin/settings/agent-auto-update` 接受 `{"enabled":true}` 或 `{"enabled":false}`，成功返回 204。关闭后仍可手动排队。
- `POST /api/admin/nodes/{id}/agent-update` 排队更新至主控当前版本并重置重试计数，当前版本相同也返回 204。节点不存在返回 404，未声明能力返回 `409 agent_update_unsupported`。
- `POST /api/admin/nodes/agent-update` 批量排队有能力且版本不同的节点，五分钟内正在更新或重启的节点跳过。返回 200 和节点 ID 数组 `{"queued":[],"skipped":[]}`。排队后仅版本为空或落后的节点在握手时领取，禁止降级。
- 两个排队接口在主控版本不是正式发布标签时均返回 `409 agent_update_unavailable`。设置与排队记入审计日志，开启自动更新或排队后唤醒长轮询。

## 运维、探针、统计与主控更新

`publicOriginSource` 依次为环境覆盖 `env`、数据库 `database`、未配置 `unset`。未配置返回空串。只有环境覆盖禁止面板编辑，返回 409 `public_origin_locked`。非空地址要求 HTTPS 源，支持域名、IPv4、方括号 IPv6 和有效端口，允许单个尾斜杠。无效返回 400 `invalid_input`。当前密码错误返回 401 `invalid_password`，启用 TOTP 时错误或重复动态码返回 401 `invalid_code`。

`agentMode` 为 `disabled`、`local`、`direct` 或 `websocket`。禁用时 Agent 监听地址为空，接入关闭。面板只读监听信息。

`GET /monitor` 的 `nodes[].metrics.net_rx` 和 `net_tx` 分别为网卡实时下载和上传速率（B/s）。上游提供 `metrics` 但省略速率字段时，对应值为 0。

`GET /monitor` 的 `nodes[].pings` 按 `task_id` 升序列出探测任务。每项含任务名 `name`、最新样本延迟 `latency_ms`、上游一小时汇总丢包率 `loss`（缺省为 0）和采样时间 `checked_at`（Unix 毫秒）。超时、负延迟或无样本时延迟为 `null`，无样本时时间为 0。每项的 `history` 复用同一次请求，按时间升序保留最近 10 个不同时间点，重复时间取最后一条。每点包含 Unix 毫秒 `ts` 和可为 `null` 的 `latency_ms`，无样本时为 `[]`。

主控向在线节点对应的 `/api/nodes/{id}/metrics?hours=1&points=60&series=ping` 请求延迟数据，进程内最多并发 2 个请求，每次限 2.5 秒、512 KiB。整批延迟请求共用 3 秒预算，超时后停止排队并返回已有结果。按探针来源和节点 ID 缓存 30 秒。刷新失败沿用旧值，可通过 `checked_at` 判断数据时效。离线或请求失败且无缓存时返回 `[]`，单节点延迟请求失败不影响节点列表。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /system` | 返回 `agentAutoUpdate`、`revision`、`ownerUsername`、`publicOrigin`、`publicOriginSource`、`publicOriginEditable`、`adminListen`、`publicListen`、`agentMode`、`agentOrigin`、`agentListen`、`backupDir`、`monitorConfigured`、`enrollmentEnabled`、`serverTime` |
| `PUT /settings/public-origin` | 提交 `{"origin":"https://sub.example.com","currentPassword":"…","code":"123456"}`。空串清除，成功返回 200 和三个 publicOrigin 字段。仅影响订阅与查量 |
| `GET /imports` / `POST /imports/{id}/confirm` | 查看四库暂存候选、冲突与外部引用；确认创建暂停车位 |
| `GET /audit` | 按 ID 倒序每次最多 100 条操作审计（支持 `action`、`target`、`before` 游标） |
| `GET /reviews` / `GET`、`POST /settlements` | 查看待核对异常读数与执行非负增量补账结算 |
| `GET /settings/carrier-trace-targets` | 返回完整生效地址 `targets`、[广东 Zstatic CDN 默认目标表及校验规则](README.md#三网回程探测协议-14-可选扩展) `defaults` 和是否与默认值不同的布尔字段 `custom` |
| `PUT /settings/carrier-trace-targets` | 用 `{"targets":{"ct4":"8.8.8.8"},"reprobe":true}` 整体替换配置。必填对象 `targets` 接受 `ct4/cu4/cm4/ct6/cu6/cm6`，支持域名或同族公网 IP，可附加十进制端口 1–65535（无前导零，IPv6 带端口时加方括号，省略端口用 33434）。域名转小写并移除末尾单点，拒绝单标签、纯数字顶级域和保留内网后缀。空白或省略的槽位恢复默认，`{}` 恢复全部默认。未知字段或非法目标 返回 `400 invalid_input`。可选 `reprobe` 默认为 false，开启时在同一事务中为已协商 `telemetry-v1` 的全部节点排队重探。提交后唤醒轮询，返回 200 和与 GET 相同结构的配置 |
| `GET /carrier-routes` | 按节点 ID 返回数组。每项含 `nodeId`、`probedAt`（Unix 毫秒）、`probePending` 和 [回程结果](README.md#三网回程探测协议-14-可选扩展) `routes`。无结果时为 0 和 `[]` |
| `POST /nodes/{id}/carrier-routes/probe` | 记录手动请求并在提交后唤醒长轮询，返回 204，节点不存在返回 404。未协商 `telemetry-v1` 返回 `409 telemetry_unsupported`，此时历史请求也不会显示为待探测 |
| `GET /monitor` | 只读请求 `RAYDECK_MONITOR_ORIGIN` 的 `/api/nodes`（超时 3 秒、上限 1 MiB），为在线节点补充 `pings`。全部请求均禁止重定向和凭据转发 |
| `GET /stats/summary` / `GET /stats/trend` | 当期汇总指标与按 UTC+8 周期起始月聚合的历史趋势（`months` 1–120，默认 12） |
| `GET /update?cached` | **零开销读取主控每 15 分钟后台自动检查的缓存结果**，恒返回 `200` 及 `{current, latest, status, checkedAt}`，同时返回已缓存的可选字段 `releaseUrl` 和 `releaseNotes`（更新服务未启用时 `status` 为 `unavailable`） |
| `GET /update?check` | 立即检查并刷新缓存。成功时返回版本信息和发布页 `releaseUrl`。`releaseNotes` 为清洗后的发布说明，超过 2000 字符时保留前 2000 字符并追加 `…`。说明为空、超时或 API 失败时省略该字段，版本检查仍可成功 |
| `GET /update` | 轮询当前安装任务状态（`running` / `ready` / `stale` / `failed` / `rollback` / `unavailable`） |
| `POST /update` | 提交 `{"target":"<语义化版本标签或40位提交号>"}` 触发校验 `SHA256SUMS`、下载、备份替换与平滑重启；重启后可通过首页响应头 `X-Raydeck-Revision` 核对版本 |
| `GET /backups` | 读取本地备份目录路径（`dir`、`dirSource`）、调度状态（`running`、`lastRunAt`、`lastError`、`nextRunAt`）、`hasAgentCA`、`totalBytes`、策略配置 `settings` 与归档列表 `items`（按时间倒序） |
| `POST /backups` | 立即创建一致性热备归档（`VACUUM INTO` + 完整性校验 + `.tar.gz` 压缩），写入后按 `maxKeep` 轮转清理最旧归档并原子更新 `SHA256SUMS` 与 `latest.tar.gz`；返回 `201 {"item", "pruned"}`，并发冲突返回 `409 backup_busy` |
| `PUT /backups/settings` | 更新备份策略（`enabled`、`interval`：`6h`/`12h`/`daily`/`weekly`、`hour`、`minute`、`weekday`、`maxKeep` 1–50、`includeAgentCA`），持久化于 `controller_settings` 并重算下一次 UTC+8 定时时间 |
| `GET /backups/{name}/download` | 流式下载指定 `.tar.gz` 归档（严格校验文件名并拒绝软链），响应带 `Content-Disposition`、`Cache-Control: no-store` 与 `X-Backup-SHA256` |
| `DELETE /backups/{name}` | 删除指定本地备份归档并同步刷新 `SHA256SUMS` 与 `latest.tar.gz`，成功返回 `204` |
