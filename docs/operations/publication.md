# 安装、配置发布与主控更新

参考：[管理 API](../protocol/admin.md) · [节点通信契约](../protocol/README.md)

## 升级 Xray 26.12.22 注意事项

先更新主控和 Agent，在旧核心运行期间对每个受影响节点单独同步出口与路由并确认成功（批量同步会跳过哈希未变的节点），再执行核心升级。`26.12.22` 已移除 SOCKS、HTTP、Shadowsocks、Trojan 出口的 `settings.servers` 和 VLESS 出口的 `settings.vnext`；托管同步会自动将单服务器、单用户的旧格式展开到扁平 `settings`，多服务器、字段冲突和本地自定义出口需手工核对。标准安装模板已直接适配 `26.12.22`。配置自检失败会保留原核心，任务错误返回末尾有效诊断（最长 1536 字节）。

## 订阅、模板与自助查询

主控当前数据库基线为 `020`（含订阅令牌、客户端凭据、配置正文与自定义模板，权限 `0600`）。普通心跳与本地模拟确认不会生成正式订阅。

1. 在管理台「**线路**」选择目标线路编辑端点与入站参数：填写订阅 host/port、传输方式（TCP / XHTTP）与加密（明文 / TLS / Reality）。Vision 需要 TLS 或 Reality；切到 XHTTP 自动关闭 Flow，切回 TCP 仍保持关闭。点击「保存并同步」后，Agent 自动合并配置、校验并重载核心，收到 `applied` 回执后订阅才会更新，失败保留原订阅。
2. 在「**车友与车位**」或「**订阅**」查看各车友的统一订阅链接、通用 VLESS、Mihomo 配置与免登录自助查询链接，并可在「**订阅**」页自定义全局 Mihomo YAML 模板或一键恢复默认。
3. 订阅仅输出已确认、已回传身份、已配端点且当前未受限的分配。双端协议达到 `1.4` 时，Agent 每 2 秒检查本地 IP 封禁并实时同步变化：封禁期间管理台返回 `ipBlockUntil` / `ip_blocked`，自助查询提示「IP 受限」，通用与 Mihomo 订阅暂时隐藏该节点，5 分钟到期后自动恢复。
4. 通过 `RAYDECK_PUBLIC_ORIGIN` 配置 HTTPS 公开源地址，禁止公开管理端口，反代禁止记录完整请求路径。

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
- **复用既有 HTTPS 入口模式**：设为公开订阅源加 `/agent`（此时 `18444` 仅监听回环），反代单独匹配 `/agent` 用 HTTP/1.1 转发到本机 `18081` 同路径、允许 WebSocket Upgrade、读超时 130 秒、关闭缓存与访问日志且不转发 Cookie/Authorization。需要保留原有回环测试节点时加设 `RAYDECK_KEEP_LOCAL_AGENTS=1`。

在「**服务器**」页添加服务器并复制一次性安装命令（10 分钟有效，含临时凭据，切勿贴入聊天或日志），在目标 Linux systemd 机器的 root 终端执行即可自动校摘要、领证、写入托管许可并拉起独立的 `raydeck-xray` 与 `raydeck-agent` 服务（管理端口 `127.0.0.1:19085`，初始无入站，保存并同步 `raydeck-in` 线路端点后创建入站），不触碰现有 3x-ui 或其他 Xray。

本地复验需准备 [Rust 双架构构建工具链](../../agent/README.md#本地构建)。以下命令在隔离网络中测试安装流程。

```sh
sh deploy/build-distribution.sh
make all
XR_ZIP=/abs/path/to/Xray-linux-64.zip unshare -Urn sh -ec 'ip link set lo up; python3 -B tests/enrollment.py'
```

## 主控首次部署与更新

### 首次部署主控（systemd）

从 [GitHub Releases](https://github.com/VauntlekV/raydeck/releases) 下载对应架构的 `raydeck-controller-linux-<arch>.gz` 与 `SHA256SUMS`，按以下步骤初始化：

1. 创建专用用户与目录：
   ```sh
   useradd --system --no-create-home --shell /usr/sbin/nologin raydeck
   install -d -m 755 /opt/raydeck /etc/raydeck
   install -d -m 700 -o raydeck -g raydeck /var/lib/raydeck
   ```
2. 校验并解压主控二进制至 `/opt/raydeck/raydeck-controller`（权限 `0755`），按需在 `/etc/raydeck/env`（权限 `0600`）配置 `RAYDECK_PUBLIC_ORIGIN`、`RAYDECK_AGENT_ORIGIN` 与 `RAYDECK_MONITOR_ORIGIN`。
3. 安装 [deploy/raydeck.service](../../deploy/raydeck.service) 至 `/etc/systemd/system/raydeck.service`，执行 `systemctl daemon-reload && systemctl enable --now raydeck`。
4. 如需管理台一键在线更新，将 [deploy/update.py](../../deploy/update.py) 放入 `/opt/raydeck/`，安装 [raydeck-update.socket](../../deploy/raydeck-update.socket) 与 [raydeck-update@.service](../../deploy/raydeck-update@.service) 后执行 `systemctl daemon-reload && systemctl enable --now raydeck-update.socket`。若从自定义 Fork 分发，可在 systemd service 中设置 `Environment=RAYDECK_GITHUB_REPO=owner/repo`。

### 主控发布与更新

正式版本通过 GitHub Actions（[.github/workflows/release.yml](../../.github/workflows/release.yml)）自动构建并发布至 GitHub Releases，同时支持 Linux `amd64` 与 `arm64`（正式 Release 保持不可变，禁止覆盖已发布标签）：

1. 在干净的 `main` 分支打严格语义化版本标签并推送（例如 `v0.1.0`）：
   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```
2. 发布工作流会自动运行前端单测、Rust Agent 的 x86_64 musl 测试、`go test ./...`、`go vet ./...` 与 `python3 -B -m unittest discover -s deploy`，随后调用 [deploy/build-distribution.sh](../../deploy/build-distribution.sh) 构建 `agent-{amd64,arm64}.gz`、`install.sh`（内嵌对应标签与摘要），将精确的 `releaseRepo`、`releaseTag` 与 `installerSHA256` 注入前端后构建 `raydeck-controller-linux-{amd64,arm64}.gz` 与 `raydeck-ops-linux-{amd64,arm64}.gz`，生成 `release.json` 和 `SHA256SUMS`，完成产物自检后发布至 GitHub Release。
3. **自动检查与一键更新**：主控启动后立即并在后台**每 15 分钟自动检查一次** GitHub Releases 的 `release.json`（结果缓存在主控内存，避免多标签页放大外部请求）。检测到更高 SemVer 版本后，管理台顶栏版本号按钮会自动点亮「**有更新**」徽标；点击顶栏版本号或进入「**系统 → 系统信息 → 主控更新**」核对版本号后点击「立即更新」，更新服务会自动根据当前 CPU 架构校验 `SHA256SUMS` 与下载包摘要（用于文件完整性校验，发布来源由 GitHub Releases 不可变标签工作流保障）、在同一文件系统备份 SQLite 并重启主控，健康检查失败自动回滚。Agent 仍按节点独立升级。

故障排查使用 `journalctl -u raydeck` 与 `journalctl -u 'raydeck-update@*'`；`/opt/raydeck/backup-*` 与 `/var/lib/raydeck/.raydeck-backup-*` 含敏感快照（仅 root 可读），确认恢复点稳定后按需清理。
