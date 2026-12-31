# 运维、部署与迁移指南

本页整合主控生产部署、安全边界、托管 Agent 接入、配置发布、构建更新、在线/离线备份与 3x-ui 迁移实操。接口与协议细节见 [管理 API](../protocol/admin.md) 与 [节点通信契约](../protocol/README.md)；Agent 本机 Xray 参数与隔离联调见 [Rust Agent 手册](../../agent/README.md)。

---

## 主控部署与管理（systemd）

在 Linux `amd64` 或 `arm64` 的 `root` 终端准备 `curl`、CA 根证书、`python3`、`util-linux` 与 `systemd`（Debian/Ubuntu 可执行 `apt-get update && apt-get install -y curl ca-certificates python3 util-linux`）：

```sh
curl -qfsSL --proto '=https' --proto-redir '=https' https://github.com/vauntlek/raydeck/releases/latest/download/install-controller.sh -o install-controller.sh &&
  sh install-controller.sh
```

### 安装、菜单与非交互配置

- **端口与重装策略**：首次安装为管理与订阅入口随机分配 `20000–29999` 的回环端口（避开临时、保留与已占端口）；重装自动沿用既有端口、账号、数据库与 `local/agent-ca`。未提供 Agent 地址时默认禁用接入。
- **管理入口与快捷命令**：安装器按固定标签校验并留存至 `/opt/raydeck/install-controller.sh`（`0755`），自动创建 `/usr/local/bin/raydeck` 软链。直接运行 `raydeck` 打开中文管理菜单；带参数时透传，例如：

```sh
# 非交互安装示例
sh install-controller.sh install --non-interactive --quiet \
  --admin-port random --public-port 25918 \
  --public-origin https://sub.example.com \
  --agent-origin https://sub.example.com/agent \
  --agent-port 25444 --monitor-origin http://127.0.0.1:9000

# 常用维护命令
raydeck status --json
raydeck configure --non-interactive --quiet --admin-port 25311
raydeck configure --non-interactive --unlock-public-origin
raydeck --print-caddy
raydeck --print-nginx
```

- **参数优先级**：`--version vX.Y.Z` 可固定安装版本；CLI 参数优先于同名 `RAYDECK_*` 环境变量（如 `RAYDECK_ADMIN_PORT`、`RAYDECK_PUBLIC_ORIGIN`、`RAYDECK_LOCK_PUBLIC_ORIGIN=1`、`RAYDECK_NON_INTERACTIVE=1`），再沿用已有配置，最后回落默认值。交互模式下回车沿用、输入 `-` 清空。`--non-interactive --quiet` 关闭提问与引导，仍保留错误与回滚提示。
- **状态查询（`status --json`）**：只读查询，不抢更新锁，不输出令牌或订阅链接；返回 `version`、`active`、`updateSocketActive`、各监听地址与入口、`publicOriginLocked`、`agentMode` 及绑定状态 `setupState`（`pending`/`expired`/`initialized`/`missing`/`unknown`）。
- **首次令牌与订阅源锁定**：
  - 建立 SSH 隧道后，在可信终端执行 `raydeck show-setup-token` 读取 24 小时有效的 `/var/lib/raydeck/local/setup.token`（`0600`）完成初始化；未绑定时可用 `raydeck reset-setup-token` 重签（与更新互斥）。两条命令均拒绝管道/重定向，严禁留存日志。
  - 首次传入的订阅地址写入 `RAYDECK_DEFAULT_PUBLIC_ORIGIN`（仅空库导入），之后可在面板带密码/TOTP 修改；`--lock-public-origin` 或 `/etc/raydeck/env` 中的非空 `RAYDECK_PUBLIC_ORIGIN` 会锁定地址，需用 `configure --unlock-public-origin` 写回数据库并恢复面板编辑。
- **反代配置**：仅转发 `/sub/`、`/mihomo/`、`/lookup/` 及可选精确路径 `/agent`，必须关闭缓存与访问日志、清除 `Cookie`/`Authorization` 并以真实连接来源覆盖 `X-Real-IP`。在 `raydeck` 菜单中可一键部署本机 Caddy（`/etc/caddy/conf.d/raydeck.caddy`）或 Nginx + Certbot（`/etc/nginx/conf.d/raydeck.conf`，支持自动签发或自定义证书，校验失败自动回滚），修改端口/域名时自动同步重载，卸载自动清理；独立反代机使用 `--print-caddy` / `--print-nginx` 导出模板。
- **监听约束与环境变量**：服务读取 `/etc/raydeck/env`（手动运行默认管理 `127.0.0.1:18080`、公开 `127.0.0.1:18081`）。管理仅允许 `127.0.0.1`；订阅及 `local`/`websocket` 的 Agent 仅允许回环；`direct` 允许指定或通配地址。`RAYDECK_AGENT_MODE` 取值 `disabled`/`local`/`direct`/`websocket`（对应默认监听空/`127.0.0.1:18443`/`:18444`/`127.0.0.1:18444`）。
- **卸载**：`raydeck uninstall` 保留配置、数据库与 Agent CA；确认备份后追加 `--purge` 才清理 `/etc/raydeck`、`/var/lib/raydeck` 与 `/opt/raydeck`。卸载不会自动移除远端或本机 Agent/Xray，但会先只读核查库中历史接入节点与本机残留并输出清理命令（库不可读时明确提示而不阻断卸载）。

---

## 部署边界、地区探测与 UFW 自动对账

- **入口隔离**：管理端口仅走本机或 SSH 隧道，严禁暴露公网；公开端口仅承载订阅、车友门户与可选 `/agent` 隧道；反代与应用日志严禁记录完整路径、令牌或凭据。
- **状态分工**：主控负责心跳、协议/核心/路由状态、配置版本、待撤权与异常待核对；主机 CPU/内存/磁盘与整机流量由外部极简探针只读提供，探针故障不影响授权与计量。
- **出口地区探测**：Agent 启动后后台依次尝试 HTTPS 请求 `ipwho.is`、`api.ip.sb`、`api.country.is`（单源 5 秒、禁重定向、无产品 UA），整轮失败等 10/60 秒最多重试三轮，成功即缓存至下次重启。安装前或服务环境中设 `RAYDECK_GEO_DISABLE=1` 可禁用；面板手填地区后自动锁定，清空恢复自动更新。
- **UFW 自动对账**：协商 `firewall-v1` 后，Agent 按生效配置的非回环网络入站维护 UFW（排除 API 与 Unix 套接字），仅在 UFW 已启用时工作，绝不自动安装或启用 UFW；设 `RAYDECK_UFW_DISABLE=1` 重启可停用对账并保留已有规则。
  - `raydeck-managed` 为保留备注；回收前复查编号与各地址族所有权，仅删无日志选项的单协议放行规则。已有外部规则须管理员在面板确认接管（复杂规则或地址族不一致时暂停等待人工核对；双协议普通放行先补齐再拆旧）。
  - 后台串行对账单轮预算 30 秒、单命令超时 10 秒、失败 15 秒重试，状态持久化于 `local/firewall.json`，可用 `ufw status numbered` / `ufw show added` 核对。落地白名单（`firewall-whitelist-v1`）默认 Fail-Closed，详见 [节点通信契约](../protocol/README.md#ufw-防火墙与落地白名单firewall-v1--firewall-whitelist-v1)。

---

## 托管 Agent 接入与配置发布

### 远程接入模式

配置 `RAYDECK_AGENT_ORIGIN` 后主控自动维护 `local/agent-ca`（须与数据库一同私密备份，已有接入记录时严禁重建）：

- **直连模式（`direct`）**：设为可达地址如 `https://control.example.invalid:18444`（默认监听 `:18444`），仅允许受信任网络访问并保持 TLS 透传。
- **复用 HTTPS 入口模式（`websocket`）**：设为公开订阅源加 `/agent`（内层 mTLS 仅监听回环），反代精确匹配 `/agent` 以 HTTP/1.1 + WebSocket Upgrade 转发至本机订阅端口，读超时 130 秒、关缓存与日志。需同时保留本地回环演示节点时加设 `RAYDECK_KEEP_LOCAL_AGENTS=1`。

在管理台「**服务器**」页预登记节点并复制 10 分钟一次性安装命令（含临时凭据，切勿贴入聊天或日志），在目标 Linux systemd 机器的 `root` 终端执行即可自动校验摘要、领证并拉起隔离的 `raydeck-xray` 与 `raydeck-agent`（管理端口 `127.0.0.1:19085`，初始无入站，不触碰既有 3x-ui 或其他 Xray）。

### 入站发布与端口冲突预检

- **入站同步与完整 JSON**：标准托管安装自带 `-managed-xray`、`-config-publisher` 与 `RAYDECK_CONFIG_DIR`。线路端点支持 `inbound-v2` 多协议同步，Reality 私钥与 VLESS 解密串经 mTLS 下发且不回显；完整 JSON 发布（≤ 256 KiB）会覆盖整份配置，提交前请先读取节点当前配置。
- **原子重载与回滚**：[deploy/publish-xray.sh](../../deploy/publish-xray.sh) 依赖 Linux、`flock` 与绝对路径环境变量 `RAYDECK_CONFIG_DIR`、`RAYDECK_XRAY_BIN`、`RAYDECK_RELOAD`。脚本持锁后依次执行 `xray run -test` 与端口复检，通过则原子替换 `config.json` 并调用 `RAYDECK_RELOAD` 验活，失败自动恢复旧配置并回滚；进程异常中断后下次调用或 `recover` 优先恢复 `rollback.json`。
- **配置自检权限**：在有 `systemd-run` 的 systemd 主机上，安装、发布和核心更新以动态用户执行自检，通过 `LoadCredential` 读取配置。自定义安装需保证动态用户能遍历核心和资源所在目录、执行核心并读取资源。标准布局保留 `/opt/raydeck-agent` 的 `0711` 和 `core/` 的 `0700` 权限。已有节点仅更新 Agent 二进制时，需另行同步发布钩子和 Agent 服务单元才能启用对应加固。
- **端口冲突预检**：Agent 领任务时预检一次，发布脚本持锁替换前再复检一次；依赖 `iproute2`（`ss`）与可见 systemd socket cgroup，仅豁免 `/system.slice/raydeck-xray.service`，冲突时中止发布并在面板上报归属（如 `tcp/443/xui`、`other`、`duplicate`），保留原运行配置与订阅。仅支持单端口与具体 IP/通配监听。

### Xray 26.12 兼容与升级

Agent 将 `latest` 解析为具体标签后再比较版本。能识别本机版本时，仅允许升级到更高版本。无法识别时仍可升级。自动回滚不受此限制。

升级核心至 `26.12.22` 前：先升级主控与 Agent，在旧核心运行期间对受影响节点逐个同步出口与路由确认生效（批量同步会跳过哈希未变节点），再执行核心升级。`26.12.22` 移除了 SOCKS/HTTP/Shadowsocks/Trojan 出口的 `settings.servers` 与 VLESS 的 `settings.vnext`；托管同步自动展开单服务器/单用户旧格式，多服务器与自定义本地出口须手工核对。自检失败会保留原核心并回报末尾诊断（≤ 1536 B）。

### 发布前本地复核命令

```sh
make check
go test -race ./...
make check-ui
# 隔离网络全链路安装复验（需双架构 Rust musl 工具链与官方 Xray 压缩包）
sh deploy/build-distribution.sh && make all
XR_ZIP=/abs/path/to/Xray-linux-64.zip unshare -Urn sh -ec 'ip link set lo up; python3 -B tests/enrollment.py'
```

---

## 构建发布与主控更新

正式版本经 [GitHub Actions](../../.github/workflows/release.yml) 不可变标签工作流自动构建 `amd64` 与 `arm64` 产物：

1. 在干净的 `main` 分支推送严格语义化版本标签（`git tag vX.Y.Z && git push origin vX.Y.Z`）。
2. 工作流自动运行前端单测、Rust musl 测试、`go test`/`vet` 与 `deploy` 更新器单测，随后通过 [deploy/build-distribution.sh](../../deploy/build-distribution.sh) 构建 Agent、`install.sh`（内嵌标签与摘要），向前端注入精确的发布元数据后构建主控与 `raydeck-ops`，最后将 `install-controller.sh`、`update.py`、systemd 单元与 `release.json` 一并写入 `SHA256SUMS` 并发布。
3. **自动检查与安全更新**：主控启动时及每 15 分钟自动拉取上游 `release.json` 缓存至内存；检测到新版本时管理台顶栏点亮「有更新」徽标。确认更新后，独立 systemd 服务 `raydeck-update@.service` 与安装器共用 `/run/raydeck-update.lock`，按同标签 `SHA256SUMS` 校验主控、`install-controller.sh` 与 `update.py`，同文件系统备份 SQLite 后替换重启，并通过 `RAYDECK_HEALTH_SOCKET=/run/raydeck/health.sock` 的 `GET /healthz` 核对 `ready` 与 `revision`，失败自动回滚（回滚至无套接字旧版时退回检查管理回环口）。

安装器与在线更新器均限制主控解压后不超过 128 MiB。已安装主控需通过安装器同步 `raydeck-update.socket` 和 `raydeck-update@.service` 才能启用写入限制。新单元将状态保存在 `/run/raydeck-update/raydeck-update.json`，锁路径不变。`/usr/local/bin/raydeck` 快捷方式由安装器创建，在线更新只替换其指向的脚本。

排障日志：`journalctl -u raydeck`、`journalctl -u 'raydeck-update@*'`；`/opt/raydeck/backup-*` 与 `/var/lib/raydeck/.raydeck-backup-*` 仅 root 可读，确认稳定后按需清理。

---

## 备份、回滚与旧库迁移

### 1. 主控在线定时热备（面板「系统 → 数据备份」）

默认输出至 `local/backups`（生产即 `/var/lib/raydeck/local/backups`，可用 `RAYDECK_BACKUP_DIR` 覆盖，目录 `0700`、文件 `0600`）。若启用 `ProtectSystem=strict` 且自定义目录位于 `/var/lib/raydeck/local` 之外，须在 systemd drop-in 中补充 `ReadWritePaths=<目录>`；目录不可用不阻断主控启动。每次备份经独立连接执行 `VACUUM INTO`、`integrity_check` 与 `foreign_key_check`，按配置打包 `local/agent-ca`（及本地 `pki/`）与 `manifest.json`，原子落盘后按 `maxKeep`（默认 10 份）轮转清理，并维护 `SHA256SUMS` 与 `latest.tar.gz` 软链便于异地 `rsync` 拉取核验。

### 2. 离线运维工具（`raydeck-ops`）

运行 `make ops` 生成 `bin/raydeck-ops`（纯本地处理，不启网络服务，请在 `0700` 演练目录操作）：

```sh
# 一致性备份与校验恢复
raydeck-ops backup controller controller.db before-upgrade
raydeck-ops restore controller before-upgrade check-controller
raydeck-ops backup agent managed-agent.db node-before
raydeck-ops restore agent node-before check-agent

# 3x-ui 只读快照暂存导入
raydeck-ops stage controller.db node-a snapshots/a.db
```

- **支持库版本白名单**：`backup`/`restore` 支持主控 **`011`～`013`、`020`～`030`** 与 Agent **`005`～`008`**（见 `cmd/raydeck-ops/main.go`）；`stage` 要求演练主控库为 **`012`～`030`**（见 `cmd/raydeck-ops/stage.go`）。持有主控 `014`～`019` 中间版本库须使用对应版本工具。
- **备份校验**：只读连接执行 `VACUUM INTO` 生成数据库副本与 `manifest.json`（含修订、库版本、最高应用版本、上下行总量、采样与待办数）；恢复自动核验 SHA-256、`integrity_check`、外键、活跃分配唯一性与清单统计。
- **3x-ui 暂存规则**：仅接收已脱离 WAL、无伴随 `-wal`/`-shm` 且非软链的独立只读快照（`mode=ro&immutable=1`），兼容 `client_traffics` + 内嵌 `inbounds.settings.clients` 或 `clients`/`client_inbounds`，按账号单次计数；计量含 `NULL` 禁止确认；仅保留凭据指纹，不复制旧链接、密码、私钥或路由。随后经 [管理 API](../protocol/admin.md#运维探针统计热备与主控更新) 核对冲突（原共享账号只选唯一来源，禁止累加余额），确认仅创建**已暂停**车位。

### 3. 升级兼容、回滚与 3x-ui 切换原则

- **历史 `008` 兼容**：`migrations/controller/schema.go` 内置识别并补齐历史上先建机主表的分叉 `008` 结构；升级前务必先热备并核对 `local/agent-ca` 及在途任务（待发布配置、待撤权、运行中核心任务），禁止用空库覆盖原库。
- **离线回滚**：先停主控服务、清理旧 `-wal`/`-shm` 后离线替换数据库并修正属主权限（`raydeck:raydeck`、`0600`），启动后核对节点实际授权、未确认计量与切换记录再恢复写入；严禁热覆盖运行库或盲目重放旧配置。
- **从 3x-ui 切换**：先在隔离环境完成暂存导入与回滚演练，正式迁移按节点分批推进——每批冻结旧面板写入、核对最后计数后由 Raydeck 接管并重发新订阅；异常时立即停写、补齐用量与撤权记录后再复核。
