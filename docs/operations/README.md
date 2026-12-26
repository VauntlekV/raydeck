# 运维与迁移原则

本页约定离线备份、旧库导入、部署边界与生产迁移验收条件。下列命令示例仅用于隔离副本。

## 本地运维工具

运行 `make ops` 构建 `bin/raydeck-ops`。该工具只处理本地文件，不启动任何网络服务。请在权限 `0700` 的独立演练目录中执行。

### 一致性备份与回滚

```sh
raydeck-ops backup controller controller.db before-upgrade
raydeck-ops restore controller before-upgrade check-controller
raydeck-ops backup agent managed-agent.db node-before
raydeck-ops restore agent node-before check-agent
```

- **当前支持库版本**（对应 `cmd/raydeck-ops/main.go` 白名单）：主控支持 **`011`、`012`、`013`、`020`～`027`**，Agent 支持 **`005`、`006`**。持有主控 `014`～`019` 中间版本库时须使用对应版本构建的 `raydeck-ops`，禁止跨版本强行覆盖。
- 备份通过只读连接执行 `VACUUM INTO`，可对活动 WAL 数据库采集一致性快照。目标目录必须尚不存在，产物包含按角色命名的数据库文件与 `manifest.json`（目录 `0700`、文件 `0600`）。备份含敏感凭据，须独立受限存放。
- `manifest.json` 记录工具修订、备份时间、库版本、最高已应用发布/授权版本、上传下载总量、最近采样、授权与待办数量。恢复时自动校验 SHA-256、`integrity_check`、外键、主控活跃分配唯一性及清单统计。
- 回滚演练须在独立隔离目录恢复并配合对应版本的二进制核对，禁止直接覆盖运行库、混用 WAL 或对恢复演练实例开放节点端口。数据库之外的证书（`local/agent-ca`、`local/pki`）、Xray 配置与二进制须独立备份。

### 旧面板数据库只读导入

在演练主控登记来源节点和对应同组线路。仅接收已脱离 WAL、完整可信的独立 SQLite 只读副本，严禁传入活动生产旧库：

```sh
raydeck-ops stage controller.db node-a snapshots/a.db
raydeck-ops stage controller.db node-b snapshots/b.db
raydeck-ops stage controller.db node-c snapshots/c.db
raydeck-ops stage controller.db node-d snapshots/d.db
```

1. 首个参数必须是已迁移至 **`012`～`027`** 的演练主控库（见 `cmd/raydeck-ops/stage.go`）。输入快照以 `mode=ro&immutable=1` 打开，存在伴随 WAL/SHM 日志或符号链接时直接拒绝。
2. 兼容 `client_traffics` + 内嵌 `inbounds.settings.clients` 或 `clients` / `client_inbounds` 关联表，按账号仅计一次上下行。计量字段出现 `NULL` 时禁止确认，需核实来源后重导。UUID 与订阅标识仅留指纹比对，不复制旧链接、密码、私钥或完整路由。
3. 通过 [管理 API](../protocol/admin.md#运维探针统计与主控更新) 逐人核对冲突与外部引用，原共享账号只选唯一来源，禁止累加两份共享余额。确认导入仅创建**已暂停**车位，凭据轮换、旧授权撤销与正式切换另行核准。

## 部署边界

用 root 按[主控一键安装步骤](publication.md#主控首次部署与更新)下载并执行 `sh install-controller.sh`。管理和订阅端口默认随机且仅限回环。运行 `sh install-controller.sh menu` 打开中文管理菜单。安装后可用 `raydeck` 进入菜单，用 `raydeck status` 查询。自动化用 `raydeck status --json` 只读获取脱敏状态。新版面板更新器同步更新主控、`install-controller.sh` 和 `update.py`。安装或配置可加 `--non-interactive --quiet` 关闭提问和成功引导。

在可信终端用本机安装器的 `show-setup-token` 查看首次令牌，经 SSH 隧道完成绑定。令牌 24 小时过期，未绑定时用 `reset-setup-token` 重签，禁止记录或转发令牌。已锁定的订阅地址用 `configure --unlock-public-origin` 保留当前地址并恢复面板编辑。订阅域名可以在面板修改，配置反代时使用 `--print-caddy` 或 `--print-nginx`，禁用缓存及访问日志，移除 Cookie 和 Authorization。

- **主控节点**：管理端口（开发默认 `127.0.0.1:18080`） 仅限本机或 SSH 隧道访问，严禁暴露到公网或普通反代；公开服务（开发默认 `127.0.0.1:18081`） 仅承载统一订阅、Mihomo 模板渲染与免登录自助查询（及可选的 `/agent` mTLS 转发入口）。反向代理与应用日志均不得记录完整请求路径、订阅令牌或凭据。
- **线路机**：独立运行[全静态 Rust Agent](../../agent/README.md) 与专用原版 Xray 实例，Xray gRPC 管理接口仅监听回环；版本变更前核对协议兼容性并分批灰度验证。
- **出口地区**：Agent 启动后在后台依次尝试 `ipwho.is`、`api.ip.sb`、`api.country.is`，仅用 HTTPS，单源最多 5 秒，不跟随重定向，且不附带 Agent 产品版本 UA。整轮失败后分别等待 10、60 秒再试，最多三轮。成功即停止，重启后重新探测。第三方服务可见请求出口 IP。如需安装前即禁用，可在运行 `install-agent.sh` 时传入 `RAYDECK_GEO_DISABLE=1`（或在服务环境中设置后重启）。手动锁定只影响主控写入。广播 IP 或出口位置有误时可手填地区，清空后恢复自动更新。
- **状态分工**：主控展示节点心跳、协议/核心状态、路由同步状态、配置版本差异、待撤权与待对账；服务器 CPU/内存/磁盘与整机流量由极简探针只读提供。

### UFW 自动对账

托管节点协商 `firewall-v1` 后，Agent 按生效配置的非回环网络入站维护 UFW，排除 API 与 Unix 套接字。仅在 UFW 已启用时执行，缺失或未启用时分别报告 `absent`、`inactive`，不会安装或启用 UFW。安装前传入 `RAYDECK_UFW_DISABLE=1`，或在 Agent 服务环境中设置该变量并重启，可停止后续对账，已有规则保留。

`raydeck-managed` 是保留备注。回收前 Agent 重新核对编号列表和各地址族的所有权，仅删除带此备注且无日志选项的单协议放行规则。已有外部入站规则需要管理员确认。批准接管精确的拒绝、限速或日志规则会将其替换为普通放行并移除原日志设置。复杂规则和地址族不一致时停止相关操作，需人工核对。双协议仅拆分普通放行，先补齐另一协议的覆盖并保留已有备注，复查后再删除旧规则。自动放行会添加不限来源的规则，依赖来源白名单的节点应提前禁用自动对账。

可用 `ufw status numbered` 和 `ufw show added` 核对本机状态。后台串行对账单轮预算 30 秒，单条命令超时 10 秒，失败后等待 15 秒重试，新配置可提前唤醒。`local/firewall.json` 保存最近报告时间及处理过的请求 ID。错误不会改变配置发布回执。修复后可重启 Agent 触发重新对账。

## 升级与历史 008 迁移兼容

升级主控前必须先对数据目录做一致性备份，并核对二进制版本、证书目录（`local/agent-ca`）与未完成任务（待发布配置、待撤权迁移、运行中核心任务），禁止用新建空库替换原库。

- 主线迁移中：`008` 添加端点传输字段，`009` 添加入站同步与发布记录，`010` 创建机主表。`migrations/controller/schema.go` 内置对历史上另一条已发布 `008`（先建机主表）结构的自动识别与兼容补齐；如遇更早或分叉的库版本不匹配，暂停升级并核对后再继续。
- 首次初始化管理员账号时，仅允许可信会话通过 SSH 隧道完成绑定，不代绑、不导出密钥；升级后确认公开入口无管理路由、历史记录完整且已有账号不会被重新初始化。

## 备份与回滚原则

1. **主控在线定时热备（面板「系统 → 数据备份」）**：主控默认在本地 `local/backups`（生产部署即 `/var/lib/raydeck/local/backups`，可通过 `RAYDECK_BACKUP_DIR` 覆盖；目录 `0700`、文件 `0600`）生成 `.tar.gz` 压缩归档。若生产环境启用了 `ProtectSystem=strict` 且将 `RAYDECK_BACKUP_DIR` 指向 `/var/lib/raydeck/local` 之外的路径，需同步在 systemd drop-in 中追加 `ReadWritePaths=<自定义目录>`；备份目录不可用时主控仍会正常启动，仅在面板中提示备份功能不可用。每次备份通过独立数据库连接执行 SQLite `VACUUM INTO` 与 `integrity_check` / `foreign_key_check`，按配置一并打包 `local/agent-ca`（及本地 `pki/`）与首条目 `manifest.json`，写临时文件原子落盘后再按最大保留份数（默认 10 份）轮转清理最旧归档，并原子维护 `SHA256SUMS` 与 `latest.tar.gz` 软链，方便异地服务器通过 `rsync` 直接拉取并用 `sha256sum -c SHA256SUMS` 校验。
2. 主控与每台 Agent 亦可按需用 `raydeck-ops` 分别做 SQLite 离线一致性备份，同步记录程序修订、数据库版本、配置版本与采样时间；敏感备份禁止入库。
3. 升级前在隔离目录验证恢复可用性，核对完整性、活跃分配唯一性、累计用量与待办任务。已发布 SQL 迁移只能追加修正。
4. 数据库回滚必须先停止主控服务、清理旧 `-wal`/`-shm` 后离线替换并修正属主权限（`raydeck:raydeck`，`0600`），启动后先核对各节点实际授权、未确认计量与切换记录再恢复写入，禁止热覆盖运行库或盲目重放旧配置。仅配置发布失败时保留上一可用版本并核对实际客户端。

## 从 3x-ui 迁移

- 先只读导入旧面板数据库快照，逐人确认车友归属、凭据引用、固定线路（不保留跨机共享额度）与期初差额。
- 正式迁移前建议在独立隔离环境完成联调与回滚演练，避免触碰现网面板、核心与防火墙。
- 正式迁移按节点分批推进：每批冻结旧系统写入、备份并核对最后计数后由 Raydeck 接管并重发新订阅。
- 任一批次出现授权冲突、账目不符或订阅异常时立即停新写，补齐期间用量与撤权记录，恢复旧系统独占写入并复核。
