<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero-light.svg">
  <img alt="Raydeck — 轻盈自治的多节点 Xray 控流调度台" src="./assets/readme/hero-light.svg" width="100%">
</picture>

<br>

[![License](https://img.shields.io/badge/License-MIT-1b1a17?style=flat-square)](LICENSE)
[![Go](https://img.shields.io/badge/Go-1.26+-1b1a17?style=flat-square&logo=go&logoColor=f7f6f1)](go.mod)
[![Rust](https://img.shields.io/badge/Rust-musl_static-1b1a17?style=flat-square&logo=rust&logoColor=f7f6f1)](agent/README.md)
[![React](https://img.shields.io/badge/React-19-1b1a17?style=flat-square&logo=react&logoColor=f7f6f1)](frontend/package.json)
[![SQLite](https://img.shields.io/badge/Storage-SQLite-1b1a17?style=flat-square&logo=sqlite&logoColor=f7f6f1)](migrations)
[![Protocol](https://img.shields.io/badge/mTLS_Protocol-v1.4-dc4b1b?style=flat-square)](docs/protocol/README.md)
[![Xray](https://img.shields.io/badge/Core-Vanilla_Xray-15803d?style=flat-square)](docs/operations/xray.md)

**轻盈自治的多节点 Xray 控流调度台** · **Lightweight, Autonomous Multi-Node Xray Control Plane**

[核心亮点](#核心亮点) · [系统架构](#系统架构) · [快速开始](#快速开始本地演示) · [开发与验证](#开发与验证) · [文档导航](#文档导航)

</div>

---

## 为什么是 Raydeck

面向个人自托管与小圈子多节点共享场景，**Raydeck** 用一套干净、低耗的架构替代分散在多台服务器上的传统面板：

- **单主控统一调度**：一台轻量 Linux 主机（单 Go 二进制 + 内嵌 React 管理台 + SQLite）统一承载成员档案、席位配额、分流规则、聚合订阅与免登录自助查量。
- **保留原版 Xray，边缘独立自治**：每台线路节点仅运行一个极简 `raydeck-agent` 管理本机原版 Xray-core，并维护独立 SQLite 原始账本。**即便主控临时离线，节点仍照常工作、精准计量并独立执行到期、耗尽与 IP 限流。**
- **克制的通信与极低资源占用**：节点通过 mTLS 主动建连主控（协议 1.4），策略采用 50 秒长轮询 + 事件即时唤醒，用量每 15 分钟仅上报有变化的增量快照，IP 封禁秒级同步，路由状态按事件上报。协商 `telemetry-v1` 后，有自定义出口的在线节点默认每 30 秒探测出口，托管节点首次就绪 15 秒后探测三网回程，此后默认每天一次。两项定时任务均可[单独关闭](docs/protocol/README.md)。
- **确定性运维与手动容灾**：不搞黑盒自动切线；故障时由机主批量手动切换到预设或临时备用线路，订阅地址保持不变，原节点恢复后自动撤权并精确对账补扣。

---

## 核心亮点

| 能力域 | 关键设计 |
| --- | --- |
| **多席位与统一订阅** | 单成员可持有多个独立席位，按成员自动聚合通用 VLESS 与自定义 Mihomo YAML 订阅及免登录查量页；支持 UTC+8 自定义月重置日、当期/默认调额、暂停、换绑与退役留账。 |
| **边缘自治与组合限流** | 节点本地独立累计上传/下载原始字节（`1 GiB = 1,073,741,824 B`），到期、耗尽、5 分钟来源 IP 超限与手动暂停各自独立判定，解除单项不会绕过其他限制。 |
| **配置、分流与核心管理** | 支持入站同步、发布前端口冲突预检、完整 JSON 原子发布与失败自动回滚、全局出口/托管落地/有序分流规则管理，以及 Xray 核心升级、重启、GeoData 更新与日志抓取（`core-v1`）。 |
| **托管接入与自动更新** | 预登记节点后生成 10 分钟一次性安装命令，从 GitHub Releases 自动部署隔离 Xray 与 Agent 并签发 90 天自动续期 mTLS 证书；主控通过独立 systemd 更新服务校验 `SHA256SUMS` 升级，健康检查失败自动回滚。 |
| **内嵌硬件质感管理台** | 零运行时外链依赖，内置 **概览、车友与车位、服务器、线路、落地、出口与分流、订阅、系统** 八大视图，支持浅色/暗夜双主题与 `Ctrl/Cmd + K` 快捷命令面板；管理入口仅监听回环端口并支持 TOTP 2FA。 |

> **明确的使用边界**：Raydeck 专注轻量可靠的私人调度，不引入跨机共享额度、自动故障切换/切回、用户登录注册商城或重型自建监控系统（服务器资源与整机流量通过只读代理复用外部极简探针）。

---

## 系统架构

Go 主控内嵌 React 管理台，通过 Protocol v1.4 与线路机上的 [Rust 全静态 Agent](agent/README.md) 通信。每个 Agent 独立托管本机原版 Xray。

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/arch-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/readme/arch-light.svg">
  <img alt="Raydeck 系统拓扑架构" src="./assets/readme/arch-light.svg" width="100%">
</picture>

</div>

### 目录结构

| 路径 | 用途 |
| --- | --- |
| `cmd/controller` · `cmd/raydeck-ops` | Go 主控与离线运维工具入口，支持一致性热备、恢复与暂存核对 |
| [`agent/`](agent/README.md) | Rust Agent，负责节点通信、本地计量与 Xray 托管 |
| `internal/controller` | 主控业务模块与适配器 |
| `internal/protocol` · `internal/shared` | 协议 1.4 的 Go 类型与 Go 端的 UTC+8 自然月计费纯规则 |
| `frontend` | 正式管理台（React 19 + TypeScript + Vite），构建产物直接嵌入主控二进制 |
| `migrations/controller` · `migrations/agent` | 两端独立 SQLite 迁移历史（当前主控 `023`、Agent `006`） |
| `configs` · `deploy` | 脱敏配置示例、托管安装脚本、Xray 原子发布脚本与 GitHub Releases 自动更新服务 |
| `assets` | 品牌几何图标（`assets/brand`）与 README 明/暗双主题原生 SVG 资产 |
| `tests` | 集成测试、端到端场景、通信开销估算与隔离环境复验脚本 |

主控与运维工具使用纯 Go 的 `modernc.org/sqlite`，可关闭 CGO 交叉编译。Agent 使用 `rusqlite` 内置 SQLite，以 `rustls` 和 musl 构建全静态单文件，无需系统动态库。Xray 单独安装。

---

## 在 VPS 安装主控

在 Linux amd64 或 arm64 的 systemd 主机上，以 root 运行以下命令。需要 curl 和 CA 根证书。

```sh
curl -qfsSL --proto '=https' --proto-redir '=https' https://github.com/VauntlekV/raydeck/releases/latest/download/install-controller.sh -o install-controller.sh &&
  sh install-controller.sh
```

管理和订阅各自随机选择一个 20000–29999 的回环端口，重装沿用。按脚本输出建立 SSH 隧道，用 `/var/lib/raydeck/local/setup.token` 中的随机令牌完成首次绑定。令牌有效期 24 小时，绑定后删除。暂不接入节点时可留空 Agent 地址。

在面板设置 HTTPS 订阅域名，再用 `sh install-controller.sh --print-caddy` 或 `--print-nginx` 生成反代片段。只转发订阅、查量及按需启用的 WebSocket 入口。端口调整、非交互安装和恢复步骤见[运维指南](docs/operations/publication.md#主控首次部署与更新)。

## 快速开始（本地演示）

在仓库根目录执行（需 Linux、Go 1.26+、Node 22+/npm、OpenSSL、GNU Make、Rust stable、对应架构的 Linux musl target、`file` 和 `musl-gcc` 或 Zig）：

```sh
make demo
```

首次运行将安装锁定依赖、构建全部二进制并生成 `local/pki` 测试证书：

1. 浏览器打开管理台 [`http://127.0.0.1:18080/`](http://127.0.0.1:18080/)。
2. 读取 `local/setup.token` 并输入其中的随机令牌，设置管理员账号、密码（12–128 字符）并完成 TOTP 动态码绑定。
3. 进入「服务器」视图即可看到默认心跳节点 `demo-01`，按 `Ctrl+C` 结束演示（已有产物可直接执行 `sh tests/demo.sh`）。

**端口与安全约定：**

- **管理接口**默认仅监听 `127.0.0.1:18080`（生产环境推荐经 SSH 隧道访问，禁止直接公网反代）。
- **公开订阅与查量**独立监听 `127.0.0.1:18081`，与管理会话完全隔离，不暴露任何管理或初始化接口。
- **节点 mTLS** 默认监听 `127.0.0.1:18443`；配置 `RAYDECK_AGENT_ORIGIN` 后自动切换为远程托管接入模式并维护 `local/agent-ca`。
- 自动化脚本使用主控每次启动轮换的 `local/admin.token`（`0600`），与浏览器机主会话互不干扰。

---

## 开发与验证

| 命令 | 说明 |
| --- | --- |
| `make dev` | 单命令一键拉起本地一体开发环境（主控管理台 `0.0.0.0:5173` HMR + 独立订阅面板多场景预览 `0.0.0.0:5174` + Go 后端热重编 + 真实 mTLS 虚拟节点自动同步最新版本与全量能力；`make frontend-dev` 为同义别名） |
| `make dev-reset` | 重置 `local/fe-demo/` 演示库并重新注入仿真数据后启动本地一体开发环境（`make frontend-dev-reset` 为同义别名） |
| `make sub-dev` | 仅启动独立订阅门户模板热刷新预览服务（直接监听 `lookup.html`，`0.0.0.0:5174`，内置多场景预设，无需编译 Go） |
| `make controller` | 构建前端管理台并内嵌编译 `bin/raydeck-controller` |
| `make agent` | 编译本机架构的全静态 Rust Agent 到 `bin/raydeck-agent` |
| `make ops` | 编译离线备份与迁移运维工具 `bin/raydeck-ops` |
| `make check` | 全量构建，运行 Go 测试与 vet，以及 Rust `cargo fmt --check`、Clippy 和 `cargo test` |
| `make check-ui` | 启动临时库与无头 Chrome 执行端到端管理台流程测试（支持 `CHROME_BIN`） |
| `cd frontend && npm test` | 运行前端出口链接解析与扁平配置单元测试 |
| `go test -race ./...` | 在临时 SQLite 与本地 TLS 环境执行并发竞态检测 |
| `python3 -B -m unittest discover -s deploy` | 验证主控 GitHub Releases 更新与回滚单元测试 |

### 本地开发流程

1. **一行命令同时拉起主控与订阅面板开发服务**：在仓库根目录执行 `make dev`（如需重置仿真数据则用 `make dev-reset`；仅调 `lookup.html` 模板可单独运行 `make sub-dev`）。脚本会在隔离目录 `local/fe-demo/` 中编译并启动本地主控（自动注入当前仓库最新发行版本号）与模拟探针，通过真实 mTLS 协议同步虚拟节点版本、IP 与全量 Agent 能力，首次启动自动注入覆盖 8 大视图的脱敏演示数据并创建免 2FA 演示账号（`demo` / `raydeck-demo-2026`），同时在同一终端拉起主控 Vite 开发服务（`0.0.0.0:5173`）与独立订阅面板多场景预览服务（`0.0.0.0:5174`）。
2. **代码迭代**：编辑 `frontend/src/**` 实时 HMR，编辑 `internal/controller/subscriptions/lookup.html` 双端毫秒级直刷，编辑 Go 后端源码自动后台增量重编并安全热重启（失败自动回滚旧主控），编辑 `internal/protocol` / `agent/src` 自动同步最新虚拟节点能力。
3. **验证与构建**：改动完成后按 [AGENTS.md](AGENTS.md) 执行对应测试与构建（`npm run build`、`npm test`、`go test ./...`、`make check-ui` 等）。

### 构建与发布（GitHub Releases）

项目通过 [GitHub Actions](.github/workflows/release.yml) 自动化构建与分发（支持 Linux `amd64` 与 `arm64`）：

```sh
git tag v0.1.0
git push origin v0.1.0
```

双架构打包需安装两个 [Rust musl target 和 Zig](agent/README.md#本地构建)。本机架构优先用 `musl-gcc`，交叉编译使用 Zig 和 `rust-lld`。

推送 `v*.*.*` 标签后，工作流会自动运行前端、Go、Rust musl 与更新器测试，构建多架构 `raydeck-controller`、`raydeck-agent`、`raydeck-ops`，生成内嵌精确摘要的 `install.sh`、`release.json` 与 `SHA256SUMS` 并发布至 GitHub Releases。主控运行期间每 15 分钟经独立更新服务检查上游 Release，并在管理台顶栏自动提示更新。详情见 [安装、配置发布与主控更新](docs/operations/publication.md#主控发布与更新)。

---

## 文档导航

| 主题 | 文档入口 |
| --- | --- |
| **概览与术语** | [开发约定](AGENTS.md) · [产品术语表](docs/glossary.md) |
| **架构与数据** | [系统架构](docs/architecture/README.md) · [数据模型](docs/architecture/model.md) |
| **通信与接口** | [节点通信契约](docs/protocol/README.md) · [管理与公开 API](docs/protocol/admin.md) |
| **运维与实操** | [运维与迁移原则](docs/operations/README.md) · [安装、配置发布与主控更新](docs/operations/publication.md) · [本机 Xray 联调边界](docs/operations/xray.md) |

---

## License

本项目采用 [MIT License](LICENSE) 开源。Go、Rust 与前端构建依赖遵循各自上游开源许可；节点运行所需的 [Xray-core](https://github.com/XTLS/Xray-core) 及 GeoData 由安装/升级流程按需从官方 GitHub Release 独立下载并校验，未打包入 Raydeck 源码或发行二进制。

---

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/raydeck-mark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/brand/raydeck-mark-light.svg">
  <img alt="Raydeck Mark" src="./assets/brand/raydeck-mark.svg" width="36">
</picture>

<br>

<sub>Raydeck · Built with Go, Rust, React, SQLite &amp; Vanilla Xray</sub>

</div>
