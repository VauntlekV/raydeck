# 安装、配置发布与主控更新

参考：[管理 API](../protocol/admin.md) · [节点通信契约](../protocol/README.md)

## 升级 Xray 26.12.22 注意事项

先更新主控和 Agent，在旧核心运行期间对每个受影响节点单独同步出口与路由并确认成功（批量同步会跳过哈希未变的节点），再执行核心升级。`26.12.22` 已移除 SOCKS、HTTP、Shadowsocks、Trojan 出口的 `settings.servers` 和 VLESS 出口的 `settings.vnext`；托管同步会自动将单服务器、单用户的旧格式展开到扁平 `settings`，多服务器、字段冲突和本地自定义出口需手工核对。标准安装模板已直接适配 `26.12.22`。配置自检失败会保留原核心，任务错误返回末尾有效诊断（最长 1536 字节）。

## 订阅、模板与自助查询

主控当前数据库基线为 `027`（含订阅令牌、客户端凭据、配置正文与自定义模板，权限 `0600`）。普通心跳与本地模拟确认不会生成正式订阅。

1. 在管理台「**线路**」选择目标线路编辑端点与入站参数：填写订阅 host/port、传输方式（TCP / XHTTP）与加密（明文 / TLS / Reality）。Vision 需要 TLS 或 Reality；切到 XHTTP 自动关闭 Flow，切回 TCP 仍保持关闭。点击「保存并同步」后，Agent 自动合并配置、校验并重载核心，收到 `applied` 回执后订阅才会更新，失败保留原订阅。
2. 在「**车友与车位**」或「**订阅**」查看各车友的统一订阅链接、通用 VLESS、Mihomo 配置与免登录自助查询链接，并可在「**订阅**」页自定义全局 Mihomo YAML 模板或一键恢复默认。
3. 订阅仅输出已确认、已回传身份、已配端点且当前未受限的分配。双端协议达到 `1.4` 时，Agent 每 2 秒检查本地 IP 封禁并实时同步变化：封禁期间管理台返回 `ipBlockUntil` / `ip_blocked`，自助查询提示「IP 受限」，通用与 Mihomo 订阅暂时隐藏该节点，5 分钟到期后自动恢复。
4. 在面板配置 HTTPS 公开源地址，或用 `RAYDECK_PUBLIC_ORIGIN` 锁定，禁止公开管理端口，反代禁止记录完整请求路径。

## 入站同步与完整配置发布

- **入站同步**：需专用隔离 Xray、启用 `-managed-xray`、`-config-publisher` 与 `RAYDECK_CONFIG_DIR`（标准安装已自带）。Reality 新私钥通过受保护管理接口与 mTLS 下发且不回显，整份配置仅留在本机磁盘。后续发布完整 JSON 会覆盖入站，请先读取服务器当前配置。
- **完整 JSON 发布**：在「**服务器**」管理入口可读取并发布完整配置（主控限 256 KiB，校验重复键、静态入站用户、托管入站与本机管理接口）。发布程序仅从标准输入读取正文，单调版本号作为唯一参数，超时 30 秒且要求幂等。
- **原子重载与回滚**：[deploy/publish-xray.sh](../../deploy/publish-xray.sh) 依赖 Linux、`flock` 以及部署者设定的绝对路径环境变量 `RAYDECK_CONFIG_DIR`、`RAYDECK_XRAY_BIN`、`RAYDECK_RELOAD`。先执行 `xray run -test` 与端口冲突复检，通过后原子替换 `config.json` 并调用 `RAYDECK_RELOAD` 健康检查；失败自动恢复旧文件并回滚重载，进程异常中断后下次调用优先处理 `rollback.json`。

## 入站端口冲突预检

保存入站或提交完整配置后，Agent 领取任务时先做一次端口预检，标准发布脚本在持锁并通过 Xray 校验后、替换文件前再复检一次。冲突时终止发布并在面板展示归属（如 `tcp/443/xui` / `other` / `duplicate`），保留原运行配置与订阅。

节点需安装 `iproute2`（`ss`）并具备可见 systemd socket cgroup，仅豁免 `/system.slice/raydeck-xray.service` 自身监听，可用 `ss -H -lntue` 核对本机归属。仅支持单个数字端口与 IP/通配监听，端口范围、端口列表与域名监听会被拒绝。

## 手动迁移

在「**车友与车位**」或迁移入口为受影响车位选择同组目标线路并核对出口后批量提交。目标必须在线、已配端点且无该车位未撤销旧授权。目标未确认前原订阅不变；确认后订阅地址不变，提醒车友更新订阅。原机恢复后自动撤权并补报增量，禁止自动切回；仅在确认原机永久丢失时由机主显式执行丢机结算。

本地复核命令：

```sh
make check
go test -race ./...
make check-ui
```

`TestManualTransfer` 覆盖在线刷新、失联冻结、失败清理、取消、批量部分失败、重复确认、切回、永久丢机与跨月结转（100 GiB 车位按原机 36 + 目标 5 + 补报 2 = 43 GiB 结算，余额 57 GiB）。

## 托管 Agent 安装与自动接入

主控配置 `RAYDECK_AGENT_ORIGIN` 后自动维护 `local/agent-ca`（须随数据库一并私密备份，已有接入记录时严禁重建）：

- **直连 HTTPS 端口模式**：设为服务器可达地址如 `https://control.example.invalid:18444`，`RAYDECK_AGENT_LISTEN` 默认 `:18444`，仅允许受信任网络访问且须保持 TLS 透传。
- **复用既有 HTTPS 入口模式**：设为公开订阅源加 `/agent`（此时 `18444` 仅监听回环），反代单独匹配 `/agent` 用 HTTP/1.1 转发到本机订阅端口同路径、允许 WebSocket Upgrade、读超时 130 秒、关闭缓存与访问日志且不转发 Cookie/Authorization。需要保留原有回环测试节点时加设 `RAYDECK_KEEP_LOCAL_AGENTS=1`。

在「**服务器**」页添加服务器并复制一次性安装命令（10 分钟有效，含临时凭据，切勿贴入聊天或日志），在目标 Linux systemd 机器的 root 终端执行即可自动校摘要、领证、写入托管许可并拉起独立的 `raydeck-xray` 与 `raydeck-agent` 服务（管理端口 `127.0.0.1:19085`，初始无入站，保存并同步 `raydeck-in` 线路端点后创建入站），不触碰现有 3x-ui 或其他 Xray。

本地复验需准备 [Rust 双架构构建工具链](../../agent/README.md#本地构建)。以下命令在隔离网络中测试安装流程。

```sh
sh deploy/build-distribution.sh
make all
XR_ZIP=/abs/path/to/Xray-linux-64.zip unshare -Urn sh -ec 'ip link set lo up; python3 -B tests/enrollment.py'
```

## 主控首次部署与更新

### 首次部署主控（systemd）

在 Linux amd64 或 arm64 的 root 终端准备 curl、CA 根证书、Python 3、util-linux 和 systemd。Debian/Ubuntu 可先执行 `apt-get update && apt-get install -y curl ca-certificates python3 util-linux`。从可信 GitHub Release 下载主控脚本，Agent 继续使用独立的 `install.sh`。

```sh
curl -qfsSL --proto '=https' --proto-redir '=https' https://github.com/VauntlekV/raydeck/releases/latest/download/install-controller.sh -o install-controller.sh &&
  sh install-controller.sh
```

首次安装随机分配管理和订阅端口，范围 20000–29999，排除本机临时端口、保留端口、已占用端口和其他服务端口。两者只监听回环。重装保留端口、账号、数据库和 CA。已有接入记录但缺少 `local/agent-ca` 时须从同一备份恢复。未提供 Agent 地址时，安装器默认禁用接入。

```sh
sh install-controller.sh install --non-interactive --admin-port random --public-port 25918 \
  --public-origin https://sub.example.com --agent-origin https://sub.example.com/agent \
  --agent-port 25444 --monitor-origin http://127.0.0.1:9000
rd=/opt/raydeck/install-controller.sh
"$rd" configure --non-interactive --quiet --admin-port 25311
"$rd" status --json
"$rd" --print-caddy
"$rd" --print-nginx
```

安装器按固定标签校验并留存到 `/opt/raydeck/install-controller.sh`（0755），健康检查失败时随程序回滚，普通卸载删除脚本、保留配置和数据。第二行 `# RAYDECK_INSTALLER_VERSION=vX.Y.Z` 标识安装器版本，源码占位符 `@TAG@` 与 `latest` 均不代表固定版本。运行 `sh install-controller.sh menu` 进入中文管理菜单。安装时若快捷命令路径空闲，会创建 `/usr/local/bin/raydeck` 软链。直接运行 `raydeck` 打开菜单，带参数时透传，例如 `raydeck status --json`。卸载只移除指向本项目的软链。菜单从交互终端读取输入，等待选择时不持更新锁。

新版更新器会从同一固定标签下载主控、`install-controller.sh` 和 `update.py`，按同一份 `SHA256SUMS` 校验并核对安装器版本头。通过健康检查后才写入 `installed`，失败时恢复原程序、脚本和数据。旧版更新器只替换主控，首次迁移请下载新版安装器，执行 `sh install-controller.sh install --non-interactive` 保留配置和数据。

- 自动化调用 `install` 或 `configure` 时组合使用 `--non-interactive --quiet`。前者关闭提问，后者省略成功引导，错误和回滚提示仍会输出。只有安装时缺少 Python 3 或 curl 才尝试用 apt 补齐依赖。
- `status` 保留文本输出。`status --json` 只读查询，不抢更新锁，不输出令牌或用户链接。返回主控版本 `version`、服务状态 `active` 和 `updateSocketActive`、监听地址 `adminListen`、`publicListen`、`agentListen`、入口 `publicOrigin`、`agentOrigin`、`monitorOrigin`、锁定标志 `publicOriginLocked`、接入模式 `agentMode` 和绑定状态 `setupState`。绑定状态为待绑定 `pending`、过期 `expired`、已绑定 `initialized`、令牌缺失或无效 `missing`、无法确认 `unknown`。数据库不可用时不可据此推断未绑定。
- 管理只允许 `127.0.0.1`。订阅及 `local`、`websocket` 的 Agent 只允许 `127.0.0.1` 或 `[::1]`，反代跟随实际订阅监听。`direct` 支持通配或指定地址。历史配置越界时须先修正。显式端口在停服前检查占用，允许复用或互换已配置的端口。
- 可用 `--version vX.Y.Z` 固定版本。参数优先于同名 `RAYDECK_*` 环境变量，再沿用已有配置，最后采用首次默认值。例如 `RAYDECK_ADMIN_PORT`、`RAYDECK_PUBLIC_ORIGIN`、`RAYDECK_LOCK_PUBLIC_ORIGIN=1` 和 `RAYDECK_NON_INTERACTIVE=1`。交互时回车沿用，地址输入 `-` 清空。只通过脚本调整端口，重启生效后同步更新 SSH 隧道和反代。
- 按输出建立 SSH 隧道。在可信终端执行 `"$rd" show-setup-token` 查看首次令牌，设置账号、密码和 TOTP。令牌文件 `/var/lib/raydeck/local/setup.token` 必须是 0600 普通文件，24 小时有效，绑定后删除。未绑定时可用 `"$rd" reset-setup-token` 重签，旧令牌立即失效。两条命令均拒绝管道和重定向，禁止记录终端输出。重签与更新互斥。
- 首次提供的订阅地址写入 `RAYDECK_DEFAULT_PUBLIC_ORIGIN`，仅在数据库尚无记录时导入。面板修改需当前密码与已启用的动态码，清空后重启仍为空。`--lock-public-origin` 或已有非空 `/etc/raydeck/env` 中的 `RAYDECK_PUBLIC_ORIGIN` 强制覆盖并锁定地址。锁定时改地址仍保持锁定。用 `"$rd" configure --non-interactive --unlock-public-origin` 将当前地址写回数据库并恢复面板编辑，也可同时用 `--public-origin` 指定新地址或传 `""` 清空。锁定与解锁参数互斥，锁定时清空必须同时解锁。仅改端口保留原地址和锁定状态。修改订阅域名后同步调整 DNS、证书和反代，Agent 地址与证书独立维护。
- 代理只放行 `/sub/`、`/mihomo/`、`/lookup/` 和可选精确路径 `/agent`。关闭访问日志、缓存，清除 Cookie 和 Authorization，用连接来源覆盖 X-Real-IP。管理接口始终走 SSH。WebSocket 转发至订阅监听端口，内层 mTLS 端口只绑定回环。在交互菜单中可直接一键自动部署本机 Caddy（`/etc/caddy/conf.d/raydeck.caddy`）或 Nginx + Certbot（`/etc/nginx/conf.d/raydeck.conf`，支持自动签发或自定义证书，校验失败自动回滚）；后续修改订阅端口或域名时自动同步更新并重载，卸载时自动清理托管反代配置。独立反代机仍可用 `--print-caddy` / `--print-nginx` 导出模板。
- 服务从 `/etc/raydeck/env` 读取配置。手工运行时 `RAYDECK_ADMIN_LISTEN` 和 `RAYDECK_PUBLIC_LISTEN` 默认分别为 `127.0.0.1:18080`、`127.0.0.1:18081`。`RAYDECK_AGENT_MODE` 可取 `disabled`、`local`、`direct`、`websocket`，省略时按 Agent 地址、开发证书、禁用的次序推导。三种启用模式的 `RAYDECK_AGENT_LISTEN` 默认依次为 `127.0.0.1:18443`、`:18444`、`127.0.0.1:18444`。
- 安装与更新共用 `/run/raydeck-update.lock`。安装器按固定标签校验 SHA-256，替换后经 `RAYDECK_HEALTH_SOCKET=/run/raydeck/health.sock` 请求 `GET /healthz` 核对 ready 和 revision。失败恢复原文件与数据。更新器仅回滚到无套接字的旧版时回退检查回环管理端口。
- `sh install-controller.sh uninstall` 保留配置、数据库与 Agent CA，重装后可恢复既有节点接入；仅在确认备份且需要彻底删除时追加 `--purge`，会清理 `/etc/raydeck`、`/var/lib/raydeck` 和 `/opt/raydeck`。卸载主控不会自动移除远端或本机的 `raydeck-agent` 与 `raydeck-xray`：卸载前会以只读方式检查数据库中的历史接入/领证节点及本机 Agent/Xray 残留，并输出清理命令；若数据库损坏或不可读，会明确提示无法确认已接入节点列表而不阻断卸载。

### 主控发布与更新

正式版本通过 GitHub Actions（[.github/workflows/release.yml](../../.github/workflows/release.yml)）自动构建并发布至 GitHub Releases，同时支持 Linux `amd64` 与 `arm64`（正式 Release 保持不可变，禁止覆盖已发布标签）：

1. 在干净的 `main` 分支打严格语义化版本标签并推送（例如 `v0.1.0`）：
   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```
2. 发布工作流会自动运行前端单测、Rust Agent 的 x86_64 musl 测试、`go test ./...`、`go vet ./...` 与 `python3 -B -m unittest discover -s deploy`，随后调用 [deploy/build-distribution.sh](../../deploy/build-distribution.sh) 构建 `agent-{amd64,arm64}.gz`、`install.sh`（内嵌对应标签与摘要），将精确的 `releaseRepo`、`releaseTag` 与 `installerSHA256` 注入前端后构建 `raydeck-controller-linux-{amd64,arm64}.gz` 与 `raydeck-ops-linux-{amd64,arm64}.gz`，将 `install-controller.sh`、`update.py`、三个 systemd 单元和 `release.json` 一并纳入 `SHA256SUMS`，完成产物自检后发布至 GitHub Release。
3. **自动检查与一键更新**：主控启动后立即并在后台**每 15 分钟自动检查一次** GitHub Releases 的 `release.json`（结果缓存在主控内存，避免多标签页放大外部请求）。检测到更高 SemVer 版本后，管理台顶栏版本号按钮会自动点亮「**有更新**」徽标；点击顶栏版本号或进入「**系统 → 系统信息 → 主控更新**」核对版本号后点击「立即更新」，更新服务会自动根据当前 CPU 架构校验 `SHA256SUMS` 与下载包摘要（用于文件完整性校验，发布来源由 GitHub Releases 不可变标签工作流保障）、在同一文件系统备份 SQLite 并重启主控，健康检查失败自动回滚。Agent 仍按节点独立升级。

故障排查使用 `journalctl -u raydeck` 与 `journalctl -u 'raydeck-update@*'`；`/opt/raydeck/backup-*` 与 `/var/lib/raydeck/.raydeck-backup-*` 含敏感快照（仅 root 可读），确认恢复点稳定后按需清理。
