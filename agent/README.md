# Raydeck Rust Agent

`raydeck-agent` 在 Linux 线路机或落地机上托管专用原版 Xray，通过 [Protocol v1.4](../docs/protocol/README.md) 主动连接 Go 主控。它使用 `rustls` 建立 mTLS 连接，使用 `rusqlite` 维护本机原始账本；编译时内置 SQLite 与 [Agent 迁移](../migrations/agent)（当前基线 `008`），musl 静态产物无需系统动态库。Xray 独立安装，标准[安装器](../deploy/install-agent.sh)使用 Xray `26.12.22`。

## 本地构建

在仓库根目录执行，需准备 Rust stable、`file`、系统 C 工具链和 `musl-tools`（跨架构构建或缺少 `musl-gcc` 时使用 Zig）：

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
export CARGO_TARGET_DIR="$(mktemp -d)"
make agent
```

`make agent` 将本机架构产物输出到 `bin/raydeck-agent`。也可单独运行 `sh deploy/build-agent.sh amd64` 或 `arm64`，脚本会核验目标架构与静态链接状态。

## 开发验证

在 Linux `amd64` 上安装 `rustfmt`、`clippy` 和 `musl-gcc` 后执行：

```sh
(
  cd agent
  export CC_x86_64_unknown_linux_musl=musl-gcc
  cargo fmt --check
  cargo clippy --locked --target x86_64-unknown-linux-musl --all-targets -- -D warnings
  cargo test --locked --target x86_64-unknown-linux-musl
)
```

## 本机 Xray 托管与联调

Agent 只管理独立的原版 Xray 实例，Xray gRPC 管理接口仅监听回环地址；联调时必须使用独立目录、证书和数据库，禁止连接现有面板管理的核心。参考 [managed-xray.example.json](../configs/managed-xray.example.json) 生成权限 `0600` 的 `local/managed.json`。

### 常用启动与自检参数

| 参数 | 用途与时机 |
| --- | --- |
| `-check-ports` | 安装前探测回环 TCP 端口 `19085`，被占用即失败 |
| `-check-config-ports config.json` | 调用 `iproute2` 的 `ss` 检查候选配置端口冲突，失败时输出冲突归属 |
| `-managed-xray local/managed.json -check-xray` | Xray 启动后验证统计读取、在线来源与获准入站用户列表，检查后退出 |
| `-managed-xray local/managed.json` | 载入节点证书连接主控，持续核对策略、用户启停与用量采样 |
| `-config-publisher` | 启用配置/入站/路由/落地发布（配合 `RAYDECK_CONFIG_DIR` 激活对应能力） |
| `-version` / `--version` | 输出当前 Agent 二进制版本号（默认 `dev`） |

托管账本 `local/managed-agent.db` 含客户端凭据，须按密钥权限保管。停止 Agent 不会自动撤销 Xray 中的现存授权。端口预检与原子重载流程见 [运维指南](../docs/operations/README.md#入站发布与端口冲突预检)。

### 本机 gRPC 接口与采样边界

- [wire.rs](src/wire.rs) 使用 `prost` 定义托管所需的 Xray API 消息子集，[xray.rs](src/xray.rs) 通过 HTTP/2 调用 `GetInboundUsers`、`AlterInbound`、`QueryStats` 与 `GetUsersStats`。调整消息字段时须对照上游 proto 字段编号并用真实 Xray 复验。
- Agent 每 5 秒采样一次计数器与在线来源，按完整用户名匹配并核对启停。Xray 进程换代、跨账期或到期边界均自动重建本地基线并无缝续算，不触发人工核对。常规每 15 分钟仅上报有变化的增量，车位本地判定耗尽时立即触发补报。
- 在线来源仅反映采样时刻状态，两轮间隔内结束的短连接可能漏记来源；移除用户会阻止新建连接，但不保证已有长连接瞬间中断。
- 主控生成 Xray `26.12` 扁平出口格式，Agent 可兼容展开旧版单服务器、单用户的 `settings.servers` 或 `vnext`；升级注意见 [Xray 26.12 兼容说明](../docs/operations/README.md#xray-2612-兼容与升级)。

## 隔离联调

在允许 `unshare -Urn` 的 Linux `amd64` 环境中准备 Go、Python 3、OpenSSL、`iproute2`、`util-linux` 与官方 Xray `26.12.22` 压缩包，先构建 Agent，再从仓库根目录运行：

```sh
set -e
out=$(mktemp -d)
go build -o "$out/controller" ./cmd/controller
xr=/path/to/Xray-linux-64.zip
python3 -B agent/run.py "$out" bin/raydeck-agent managed "$xr"
python3 -B agent/run.py "$out" bin/raydeck-agent enrollment "$xr"
python3 -B agent/run.py "$out" bin/raydeck-agent sync_cost
```

[run.py](run.py) 为每个场景创建独立临时目录与仅含回环接口的网络命名空间：

- `managed`（[tests/managed.py](../tests/managed.py)）：使用真实 Xray 验证策略下发、暂停、离线自治、重启、计量与撤权（校对压缩包摘要）。
- `enrollment`（[tests/enrollment.py](../tests/enrollment.py)）：验证托管安装领证流程（校对压缩包摘要）。
- `sync_cost`（[tests/sync_cost.py](../tests/sync_cost.py)）：测量 100 秒回环通信量并估算 30 天空闲控制面开销，无需 Xray 压缩包。
