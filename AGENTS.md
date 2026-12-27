# Raydeck 开发约定

1. 先读 [README](README.md)、[系统架构](docs/architecture/README.md) 和 [产品术语](docs/glossary.md)。涉及通信、接口或部署时再读 [节点协议](docs/protocol/README.md)、[管理 API](docs/protocol/admin.md) 与 [运维指南](docs/operations/README.md)。
2. 仅修改任务涉及的模块。Go 主控 `internal/controller` 与 Rust Agent `agent/` 禁止相互导入，仅通过 Protocol v1.4 通信。Go 侧协议类型放在 `internal/protocol`。两端共用 `migrations/agent/*.sql` 定义的 Agent 库结构，各自管理本机数据库，禁止通过 `internal/shared` 暴露数据库结构或运行时依赖。
3. 中文文档、英文标识符。`main` 为主分支，按需开功能分支，使用 Conventional Commits。已发布的数据库迁移只能追加修正，不得改写或删除历史 SQL。
4. 按修改范围执行验证并报告实际结果：Go 后端运行 `go test ./...`、`go vet ./...`（涉及并发或协议时追加 `go test -race ./...`）。Rust Agent 在 `agent/` 下设置 `export CC_x86_64_unknown_linux_musl=musl-gcc`，运行 `cargo fmt --check`、`cargo clippy --locked --target x86_64-unknown-linux-musl --all-targets -- -D warnings` 和 `cargo test --locked --target x86_64-unknown-linux-musl`。前端在 `frontend/` 运行 `npm ci`、`npm run build`、`npm test`，涉及界面交互时运行 `make check-ui`；涉及更新器运行 `python3 -B -m unittest discover -s deploy`。涉及两端协议时必须验证断线重连、重复消息与版本不兼容。
5. 正式发布通过推送语义化版本标签（`v*.*.*`）触发 `.github/workflows/release.yml` 自动构建并发布至 GitHub Releases；`frontend/src/distribution.ts` 在仓库中保持默认占位值，仅在发布构建期注入具体标签与安装脚本摘要。每次 Release 工作流发布完成后，必须及时通过 `gh release edit <tag>` 将该版本的 GitHub Release 正文补全为面向用户的中文「## 更新内容」（简明列出功能变更、问题修复及必要的迁移/升级 `> 提示：`，并保留 `**Full Changelog**` 对比链接），不可仅留自动生成的英文 commit 列表。
6. 真实凭据、订阅、生产配置、数据库、访问正文及本地目录（`archive/`、`local/`）禁止入库，只提交脱敏的 `configs/*.example.*`，禁用完整订阅路径日志。
7. 本地开发不读写生产服务。不得自动切换线路、自动切回或恢复跨机共享额度。保留 `frontend/dist/.keep` 以保证无前端构建产物时 Go 嵌入编译正常。
8. 凡新增或调整功能、协议能力、公开接口契约、Agent 能力或数据结构，开发完毕后必须核查并同步本地开发环境（`frontend/dev-demo.mjs`、`frontend/dev-sub.mjs`、`frontend/vite.config.ts` 等），优先通过实时读取源码或走真实协议接口自动追踪项目进展，避免硬编码过期版本号、能力表或演示数据结构；必要时用 `make dev` / `make dev-reset` 实测验证主控与订阅面板双端热刷一致。
