# Raydeck Rust Agent

`raydeck-agent` 在 Linux 线路机上托管原版 Xray，通过 [Protocol v1.4](../docs/protocol/README.md) 主动连接 Go 主控。它用 rustls 建立安全连接，用 `rusqlite` 维护本地账本。编译时内置 SQLite 与 [Agent 迁移](../migrations/agent)，musl 发行文件无需系统动态库。Xray 独立安装。

## 本地构建

从仓库根目录执行。准备 Rust stable、`file`、系统 C 工具链和 `musl-tools`。只构建本机版本时安装对应的 Rust target 即可。跨架构构建需要 Zig，本机缺少 `musl-gcc` 时也可用 Zig。

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
export CARGO_TARGET_DIR="$(mktemp -d)"
make agent
```

`make agent` 将本机版本安装到 `bin/raydeck-agent`。也可以单独运行 `sh deploy/build-agent.sh arm64` 或 `sh deploy/build-agent.sh amd64`，脚本检查架构和静态链接后输出二进制路径。

## 开发验证

在 Linux amd64 上安装 `rustfmt`、`clippy` 和 `musl-gcc` 后执行以下命令。

```sh
(
  cd agent
  export CC_x86_64_unknown_linux_musl=musl-gcc
  cargo fmt --check
  cargo clippy --locked --target x86_64-unknown-linux-musl --all-targets -- -D warnings
  cargo test --locked --target x86_64-unknown-linux-musl
)
```

## 隔离联调

在允许 `unshare -Urn` 的 Linux amd64 环境准备 Go、Python 3、OpenSSL、iproute2、util-linux 和安装器指定的 Xray `26.12.22` 官方压缩包。先按上文构建 Agent，再从仓库根目录运行。

```sh
set -e
out=$(mktemp -d)
go build -o "$out/controller" ./cmd/controller
xr=/path/to/Xray-linux-64.zip
python3 -B agent/run.py "$out" bin/raydeck-agent managed "$xr"
python3 -B agent/run.py "$out" bin/raydeck-agent enrollment "$xr"
python3 -B agent/run.py "$out" bin/raydeck-agent sync_cost
```

[run.py](run.py) 为每个场景创建临时工作目录和仅启用回环接口的网络命名空间。`managed` 验证托管策略与计量，`enrollment` 验证安装领证，两者都会核对压缩包摘要。`sync_cost` 测量空闲通信量，无需压缩包。托管参数和采样限制见 [Xray 联调说明](../docs/operations/xray.md)。
