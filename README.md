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
[![Xray](https://img.shields.io/badge/Core-Vanilla_Xray-15803d?style=flat-square)](agent/README.md#本机-xray-托管与联调)

**轻盈自治的多节点 Xray 控流调度台** · **Lightweight, Autonomous Multi-Node Xray Control Plane**

[核心亮点](#核心亮点) · [系统架构](#系统架构) · [快速开始](#快速开始) · [开发与验证](#开发与验证) · [文档导航](#文档导航)

</div>

---

## 为什么是 Raydeck

面向个人自托管与小圈子多节点共享场景，**Raydeck** 用一套低耗、透明的架构替代分散在多台服务器上的传统面板：

- **单主控统一调度**：单 Go 二进制 + 内嵌 React 管理台 + SQLite 统一承载车友档案、车位配额、多协议线路、分流规则、聚合订阅与免登录车友门户。
- **原版 Xray，边缘独立自治**：每台线路机仅运行一个全静态 Rust `raydeck-agent` 托管本机原版 Xray-core，并维护独立 SQLite 原始账本。**主控临时离线时，节点照常转发、精准计量并独立执行到期、耗尽与 IP 限流。**
- **克制通信，低开销同步**：节点经 mTLS 主动建连主控（Protocol v1.4）。策略采用 50 秒长轮询 + 事务即时唤醒；用量每 15 分钟仅上报增量（耗尽时即刻补报）；IP 封禁秒级同步；定时出口探测与每日三网回程均可[单独关闭](docs/protocol/README.md)。
- **确定性运维与手动容灾**：不做黑盒自动切线；故障时由机主批量手动切换到备用线路，订阅地址保持不变，原机恢复后自动撤权并精确对账补扣。

---

## 核心亮点

| 能力域 | 关键设计 |
| --- | --- |
| **多席位与宽屏门户** | 单车友可持多个独立车位，支持固定配额/期限及不限流量/无限期（`unlimited-v1`）、UTC+8 自定义月重置日、当期/默认调额、暂停、换绑与退役留账；聚合多协议通用订阅、自定义 Mihomo YAML 与脱敏宽屏自助门户（含按需单节点导出）。 |
| **边缘自治与组合限流** | 节点本地独立累计上下行原始字节（`1 GiB = 1,073,741,824 B`），到期、耗尽、5 分钟来源 IP 超限与手动暂停各自独立判定，解除单项不会绕过其余限制；Xray 换代与跨期自动无感续算。 |
| **多协议入站与分流核心** | 支持 VLESS（含原生后量子加密 `vlessenc`）、VMess、Trojan、Shadowsocks（2022/AEAD）与 Hysteria 2 入站同步（`inbound-v2`）、端口冲突预检、完整 JSON 原子发布回滚、托管落地（多 IP 绑定 + UFW 白名单）与有序分流，以及 Xray 核心升级、GeoData 更新与日志抓取（`core-v1`）。 |
| **托管接入与安全更新** | 预登记节点后生成 10 分钟一次性安装命令，自动部署隔离 Xray 与 Agent 并签发 90 天自动续期 mTLS 证书；主控支持本机热备、Caddy/Nginx 一键反代配置，以及经独立 systemd 服务校验 `SHA256SUMS` 的安全更新与失败回滚。 |
| **内嵌硬件质感管理台** | 零运行时外链依赖，内置 **概览、车友与车位、服务器、线路、落地、出口与分流、订阅、系统** 八大视图，支持浅/暗双主题、卡片拖拽排序与 `Ctrl/Cmd + K` 命令面板；管理入口仅监听回环并支持 TOTP 2FA。 |

> **明确的使用边界**：Raydeck 专注轻量可靠的私人调度，不引入跨机共享额度、自动故障切换/切回、用户注册商城或重型自建监控（服务器资源与整机流量通过只读代理复用外部极简探针）。

---

## 系统架构

Go 主控内嵌 React 管理台，通过 Protocol v1.4 与线路机上的 [Rust 全静态 Agent](agent/README.md) 通信，每个 Agent 独立托管本机原版 Xray。详细架构与故障边界见 [系统架构](docs/architecture/README.md)。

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
| `cmd/controller` · `cmd/raydeck-ops` | Go 主控与离线运维工具入口（一致性热备、校验恢复与旧库暂存导入） |
| [`agent/`](agent/README.md) | 全静态 Rust Agent（musl + `rustls` + 内置 SQLite），负责节点通信、本地计量与 Xray 托管 |
| `internal/controller` | 主控业务模块（管理 API、节点调度、接入鉴权、订阅渲染、账本入账与配置校验） |
| `internal/protocol` · `internal/shared` | Protocol v1.4 的 Go 类型定义与 UTC+8 自然月计费纯规则 |
| `frontend` | 正式管理台（React 19 + TypeScript + Vite），构建产物直接嵌入主控二进制 |
| `migrations/controller` · `migrations/agent` | 两端独立 SQLite 迁移历史（当前基线：主控 `030`、Agent `008`） |
| `configs` · `deploy` | 脱敏配置示例、主控/Agent 安装脚本、Xray 原子发布脚本与更新服务 |
| `assets` · `tests` | 品牌图标与双主题 SVG、集成测试、端到端场景与通信开销复验脚本 |

---

## 快速开始

### 生产部署（Linux VPS）

在 Linux `amd64` 或 `arm64` 的 systemd 主机上以 `root` 运行（需 `curl` 与 CA 根证书）：

```sh
curl -qfsSL --proto '=https' --proto-redir '=https' https://github.com/VauntlekV/raydeck/releases/latest/download/install-controller.sh -o install-controller.sh &&
  sh install-controller.sh
```

脚本会为管理与订阅入口随机分配 20000–29999 的回环端口（重装沿用）。安装完成后按提示建立 SSH 隧道，通过 `raydeck show-setup-token` 获取 24 小时有效的首次绑定令牌完成初始化，再在 `raydeck` 管理菜单中一键配置 Caddy / Nginx 反代或导出反代片段。完整参数、非交互部署、备份与卸载说明见 [运维指南](docs/operations/README.md)。

### 本地演示

在仓库根目录运行（需 Linux、Go 1.26+、Node 22+、OpenSSL、Make、Rust stable、对应架构 musl target、`file` 及 `musl-gcc` 或 Zig）：

```sh
make demo
```

首次运行将自动编译全部组件并生成 `local/pki` 测试证书：打开 [`http://127.0.0.1:18080/`](http://127.0.0.1:18080/)，用 `local/setup.token` 完成初始化后即可在「服务器」视图看到默认节点 `demo-01`（已有产物可直接执行 `sh tests/demo.sh`）。

> 开发默认端口：管理台 `127.0.0.1:18080`（禁公网暴露）、公开订阅/门户 `127.0.0.1:18081`、节点 mTLS `127.0.0.1:18443`；自动化脚本使用启动轮换的 `local/admin.token`（`0600`）。

---

## 开发与验证

| 命令 | 说明 |
| --- | --- |
| `make dev` | 一键拉起本地一体开发环境（主控管理台 `:5173` HMR + 独立车友门户预览 `:5174` + Go 热重编回滚 + 真实 mTLS 虚拟节点自动同步最新版本与全量能力；`local/fe-demo/` 首次自动注入免 2FA 演示账号 `demo` / `raydeck-demo-2026`；别名 `make frontend-dev`） |
| `make dev-reset` | 重置 `local/fe-demo/` 演示库并重新注入仿真数据后启动（别名 `make frontend-dev-reset`） |
| `make sub-dev` | 仅启动车友门户模板（`lookup.html`）多场景热刷预览（`:5174`，无需编译 Go） |
| `make controller` / `make agent` / `make ops` | 分别构建内嵌前端的主控、本机全静态 Rust Agent 与离线运维工具至 `bin/` |
| `make check` | 全量构建并运行 Go 测试/vet 与 Rust `fmt`/`clippy`/`test` |
| `make check-ui` | 启动临时库与无头 Chrome 执行端到端管理台流程测试（支持 `CHROME_BIN`） |
| `cd frontend && npm test` | 运行前端单元测试（协议编辑、出口策略、节点排序等） |
| `go test -race ./...` | 执行并发竞态检测 |
| `python3 -B -m unittest discover -s deploy` | 验证主控安装、更新与回滚单元测试 |

### 发布（GitHub Releases）

推送语义化版本标签（`git tag vX.Y.Z && git push origin vX.Y.Z`）后，[GitHub Actions](.github/workflows/release.yml) 会自动执行全量测试、构建 `amd64`/`arm64` 产物、生成内嵌精确摘要的 `install.sh`、`release.json` 与 `SHA256SUMS` 并发布至 GitHub Releases。本地双架构打包需安装两个 [Rust musl target 与 Zig](agent/README.md#本地构建)，发布与更新机制详见 [运维指南](docs/operations/README.md#构建发布与主控更新)。

---

## 文档导航

| 主题 | 文档入口 |
| --- | --- |
| **概览与术语** | [开发约定](AGENTS.md) · [产品术语表](docs/glossary.md) |
| **架构与数据** | [系统架构](docs/architecture/README.md) · [数据模型与迁移](docs/architecture/model.md) |
| **通信与接口** | [节点通信契约](docs/protocol/README.md) · [管理与公开 API](docs/protocol/admin.md) |
| **运维与 Agent** | [运维、部署与迁移指南](docs/operations/README.md) · [Rust Agent 与 Xray 托管](agent/README.md) |

---

## License

本项目采用 [MIT License](LICENSE) 开源。节点运行所需的 [Xray-core](https://github.com/XTLS/Xray-core) 及 GeoData 由安装/升级流程按需从官方 GitHub Release 独立下载并校验，未打包入 Raydeck 源码或发行二进制。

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
