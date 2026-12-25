# 工程维护约定

## 检查与质量门禁入口

根目录执行 `make lint`、`make test` 和 `make build`：

- **Go 服务端**（纯 Go 标准库 + `modernc.org/sqlite` + `golang.org/x/text`，保持 `CGO_ENABLED=0` 零外部 SDK 膨胀）：
  - `gofmt -l ./cmd ./internal ./web`（输出必须为空）
  - `go vet ./cmd/... ./internal/... ./web`
  - `go test -count=1 ./cmd/... ./internal/... ./web`
- **Web 前端**（`web/`，Node.js 22.18+ 与 `npm`）：
  - `npm run copy-assets && npm run typecheck && npm run lint && npm test && npm run build`（ESLint 执行 `--max-warnings 0` 零警告门禁）
- **浏览器网页剪藏扩展**（`extension/`，统一使用 `npm`，`postinstall` 自动幂等应用上游 GFM 表格补丁，详见 `extension/README.md`）：
  - `npm test && npm run build && npm run build:firefox`

## CSS 与主题架构

`web/src/styles.css` 是全局样式与设计令牌的唯一入口：

- 组件布局与交互统一采用 **Tailwind CSS v4**（`@theme` 语义令牌映射至 `--bg-*` / `--text-*` / `--border-*` / `--accent*` 自定义属性）；旧版 `layer(legacy)` 样式表已全部完成迁移并清零。
- 深浅色主题切换保持 `0ms` 即时生效（仅切换根类名与 CSS 变量，严禁触发编辑器 ProseMirror / CodeMirror 实例卸载重建）。
- 编辑器（`web/src/editor/`）、多维表格画布及视图（`web/src/table/styles/`）与第三方画板（Excalidraw）的作用域样式按职责独立维护。

## 跨层同构与安全边界约定

- **双连接池读写分离**：SQLite 通过单连接立即事务写池（`s.db`，`MaxOpenConns=1, _txlock=immediate`）与并发只读 WAL 池（`s.roDB()`，`query_only=1`）分离读写；涉及在线数据库快照热替换（`backup.go`）的路径统一受 `s.dbMu` 读写锁保护。
- **多维表格公式与筛选同构**：`internal/server/bitable_eval.go` 与 `web/src/table/formula.ts` / `compute.ts` / `engine.ts` 共享 `internal/server/testdata/formula_conformance.json` 一致性测试集；新增公式函数或筛选操作符时必须同步更新双端实现与一致性用例。
- **零信任公开边界**：
  - 只读分享（`/s/:token`）在 `restrictShareView` 中必须于服务端完成过滤与排序后再剥离隐藏列，无效表达式必须 Fail-Closed（返回 `422`），严禁回退整表；
  - 公开表单（`/f/:token`）必须保持物理只写隔离，绝不在任何响应中查询或返回 `bt_records` 既有数据；
  - 附件读取（`GET /files/{id}/{name}`）必须校验管理员会话、有效 API 凭证、活跃表单预览凭证或当前启用且在作用域内引用该附件的公开分享。
- **双面板多实例隔离**：`DocPage`、`TablePage` 与 `Outline` 支持在 `SplitWorkspace` 左右分屏中同时挂载多个实例，任何 DOM 查询与滚动监听必须限定在面板自身的 `containerRef` / `scrollRef` 内，禁止使用全局 `document.querySelector('.doc-main ...')`。
- **许可证边界**：根项目 LICENSE 由版权人选择并发布；`extension/` 目录下的 AGPL-3.0 声明与上游许可证继续完整保留。
