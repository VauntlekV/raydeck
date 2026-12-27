# Agent 本机 Xray 联调与兼容边界

Rust Agent 管理专用的原版 Xray 实例，管理接口只监听回环地址。联调使用独立目录、证书和数据库，禁止连接现有面板管理的核心。标准[安装器](../../deploy/install-agent.sh)使用 Xray `26.12.22`。

## 托管与自检

根据本机管理端口和获准入站填写 [managed-xray.example.json](../../configs/managed-xray.example.json)，保存为权限 `0600` 的 `local/managed.json`。下表各参数均传给 `raydeck-agent`。

| 参数 | 用途与时机 |
| --- | --- |
| `-check-ports` | 安装前尝试绑定回环 TCP 端口 `19085`，被占用即失败 |
| `-check-config-ports config.json` | 使用 iproute2 的 `ss` 检查候选 Xray 配置的监听端口，失败时输出冲突原因 |
| `-managed-xray local/managed.json -check-xray` | Xray 启动后读取本机统计、在线来源与获准入站的用户列表，检查后退出 |
| `-managed-xray local/managed.json` | 载入已签发的节点身份，连接主控并持续核对策略、用户和用量 |

托管账本 `local/managed-agent.db` 含客户端 UUID，按密钥保管。停止 Agent 不会自动撤销 Xray 中的现有授权。配置发布需指定 `-config-publisher`，同时设置 `RAYDECK_CONFIG_DIR` 可启用入站编辑和路由同步。详见[端口预检与配置发布](publication.md#入站端口冲突预检)。

## 本机管理接口与采样

[wire.rs](../../agent/src/wire.rs) 用 `prost` 定义托管所需的消息子集。[xray.rs](../../agent/src/xray.rs) 通过 HTTP/2 调用 `GetInboundUsers`、`AlterInbound`、`QueryStats` 和 `GetUsersStats`。调整消息字段时须核对上游字段编号和类型，并用真实 Xray 复验。

Agent 每 5 秒采样一次，按完整用户名匹配计数器。Xray 进程换代后自动重建本地基线并继续累加，不触发人工核对。在线来源只反映采样时刻，两轮之间结束的短连接可能漏记来源。移除用户会限制新连接，已有长连接可能继续传输。

## 隔离联调

按 [Agent 隔离联调指南](../../agent/README.md#隔离联调) 构建二进制，通过 [agent/run.py](../../agent/run.py) 在独立回环网络中运行以下场景。

- `managed` 调用 [tests/managed.py](../../tests/managed.py)，使用真实 Xray 验证策略下发、暂停、离线更新、重启、用量与撤权。
- `sync_cost` 调用 [tests/sync_cost.py](../../tests/sync_cost.py)，测量 100 秒内的回环流量并估算 30 天的空闲控制面开销。

## 版本兼容

主控生成 Xray `26.12` 扁平出口配置。Agent 可展开旧版单服务器、单用户的 `settings.servers` 或 `vnext`，多服务器与本地自定义出口需手工核对。升级前参阅 [Xray 升级注意事项](publication.md#升级-xray-261222-注意事项)。
