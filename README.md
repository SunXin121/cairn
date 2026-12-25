<div align="center">

<img src="web/public/favicon.svg" width="76" height="76" alt="Cairn Logo" />

# Cairn

**轻量、自托管的 AI 原生知识库与多维表格工作台**  
多用户工作空间隔离与知识库级协同 · 双模式 Markdown 编辑器 · 7 视图多维表格与记录即文档 · 25+ 平台网页剪藏 · 私有远程 MCP · 端到端加密云备份

[![CI](https://github.com/SunXin121/cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/SunXin121/cairn/actions/workflows/ci.yml)
[![Docker Image](https://github.com/SunXin121/cairn/actions/workflows/docker.yml/badge.svg)](https://github.com/SunXin121/cairn/actions/workflows/docker.yml)
[![Web Clipper](https://github.com/SunXin121/cairn/actions/workflows/extension.yml/badge.svg)](https://github.com/SunXin121/cairn/actions/workflows/extension.yml)
[![Latest Release](https://img.shields.io/github/v/release/SunXin121/cairn?label=Release&color=0ea5e9)](https://github.com/SunXin121/cairn/releases)
[![Docker Pulls](https://img.shields.io/badge/GHCR-ghcr.io%2Fsunxin121%2Fcairn-0369a1?logo=docker&logoColor=white)](https://github.com/SunXin121/cairn/pkgs/container/cairn)
[![Footprint](https://img.shields.io/badge/Scratch_Image-~19_MB-0f766e)](Dockerfile)

[界面预览](#-界面预览) · [核心特性](#-核心特性) · [快速部署](#-快速部署) · [网页剪藏](#-网页剪藏扩展) · [远程 MCP](#-私有远程-mcp-与-ai-接入) · [配置参考](#️-环境变量配置) · [云端备份与离线](#-云端加密热备份与离线绘图) · [本地开发](#️-本地开发)

</div>

<br />

![Cairn 所见即所得 Markdown 编辑器与实时绘图预览](docs/images/editor.webp)

---

## ✨ 为什么选择 Cairn？

| 设计目标 | Cairn v2 的实现方式 |
| :--- | :--- |
| **极致轻量，单文件交付** | 纯 Go 单二进制 + 纯 Go SQLite（读写分离双连接池 WAL 模式）+ 构建期 `gzip -9` 静态预压缩；`FROM scratch` 生产容器镜像约 **19 MB**，零外部 SDK 膨胀，低配 VPS 与家庭 NAS 均可轻松常驻。 |
| **文档与多维表格深度融合** | 兼顾沉浸式写作（ProseMirror + CodeMirror 6 双模/分栏编辑、黄金三角绘图、左右分屏工作台）与全栈多维表格（20 种字段、7 类视图、同构公式引擎、「记录即文档」与「左表右文」游标联动）。 |
| **AI 原生与私有远程 MCP** | 内置 `/mcp` Streamable HTTP 服务端（覆盖文档与多维表格全生命周期读写工具），支持 OAuth 2.1 + PKCE 动态授权、细粒度 `qj_...` 密钥与乐观锁防覆盖；公开分享原生支持 `.md`、`/llms.txt` 与作用域全文检索。 |
| **多用户隔离与站内知识库协同** | 原生支持多账号体系（系统管理员与普通成员）、默认私密的工作空间全链路隔离（覆盖知识库、文档、多维表格、全文检索、标签、模板、剪藏、MCP 与附件），并支持按知识库添加站内协作者（`owner` / `editor` / `viewer` 三级角色与 `/api/events` 实时协同推送）。 |
| **纵深安全与 100% 数据主权** | 每位用户独立拥有 **Passkey (WebAuthn)** 免密硬件认证、**TOTP 两步验证**（浏览器本地离线生成二维码）与设备会话管控；结合**严格作用域附件鉴权**及 **S3 / WebDAV / 本地目录 AES-256-GCM 增量热备份与在线恢复**。 |

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/bitable-grid.webp" alt="飞书风格多维表格网格视图" />
      <p align="center"><sub><b>多维表格 · 分组网格视图</b>：20 种字段、冻结列、同构公式推导与「记录即文档」</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/bitable-gantt.webp" alt="多维表格排期甘特图" />
      <p align="center"><sub><b>多维表格 · 甘特排期视图</b>：拖拽改期、状态着色、进度填充与前置任务依赖箭头</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/share-dark.webp" alt="零编辑器极速公开文档站深色模式" />
      <p align="center"><sub><b>文档站级公开分享（深色模式）</b>：自定义短链别名、作用域搜索、大纲与按需 SEO</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/mcp-settings.webp" alt="私有远程 MCP 授权与密钥管理" />
      <p align="center"><sub><b>私有远程 MCP 中心</b>：一键复制客户端配置、OAuth 2.1 授权与细粒度 API Key 撤销</sub></p>
    </td>
  </tr>
</table>

---

## 🧩 系统架构

```mermaid
flowchart TB
  subgraph Clients["多端入口与生态接入"]
    Web["桌面 / 移动浏览器 & PWA<br/>(ProseMirror + CM6 双模编辑器 · Glide 多维表格 · 左右分屏)"]
    Clip["浏览器网页剪藏扩展<br/>(Chrome · Edge · Firefox · 原生 /api/clip · 25+ 站点适配)"]
    AI["AI Agents (Claude · Cursor)<br/>(/mcp Streamable HTTP · 文档 + 多维表格全套工具 · /llms.txt)"]
    FormVisitor["外部协作填表访客<br/>(/f/:token 严格只写公开收集表单)"]
  end

  subgraph Core["Cairn 单二进制服务 (~19 MB Scratch Image)"]
    Auth["安全与鉴权网关<br/>Passkey WebAuthn · TOTP 2FA · 设备会话 · 作用域附件鉴权 · 审计日志"]
    DocEng["文档与模板引擎<br/>行级 Delta 保存 · SSE 三路自动合并 · 双链反链 · 三类模板中心"]
    TabEng["多维表格与同构计算引擎<br/>7 类视图 · 服务端/前端同构公式 · 记录即文档 · IndexedDB 离线队列"]
    ShareEng["公开文档站与表单引擎<br/>/s/:slug 只读分享站 · 视图列裁剪 · /f/:token 只写收集与条件显隐"]
    SearchEng["全文检索与实时同步<br/>CJK 单双字混合 FTS5 · 表格行级索引 · /api/events SSE 推送"]
    BackupEng["在线加密热备份引擎<br/>VACUUM INTO 热快照 · SHA-256 增量去重 · CAIRNENC1 AES-256-GCM"]
  end

  subgraph Storage["单目录持久化 (data/) & 云端灾备"]
    DB[("qingjian.db<br/>SQLite WAL 双连接池")]
    Files[("files/<br/>SHA-256 去重附件库")]
    Cloud[("S3 / R2 / MinIO / WebDAV / NAS<br/>端到端加密快照与增量附件块")]
  end

  Web & Clip & AI & FormVisitor --> Auth
  Auth --> DocEng & TabEng & ShareEng & SearchEng & BackupEng
  DocEng & TabEng & ShareEng & SearchEng --> DB & Files
  BackupEng --> DB & Files
  BackupEng -.->|"SigV4 / WebDAV / Local"| Cloud
```

---

## 🌟 核心特性

### 1. 双模式 Markdown 写作、黄金三角绘图与左右分屏
- **所见即所得 / 分栏 / 源码无缝切换**：基于直接 `@milkdown/core`（ProseMirror）与 CodeMirror 6 构建，`Ctrl/⌘ + /` 在 16ms 内切换所见即所得、双栏实时对照与 Markdown 源码模式并保持块级行号同步；支持 `/` 斜杠菜单、块级拖拽、GFM 表格、任务列表、代码高亮、KaTeX 公式、软换行还原、提示块（Callout）与 `<details>` 折叠块。
- **黄金三角图形引擎与双向无损文件**：内置 **Mermaid** 文本图表、**Excalidraw** 手绘画板（支持中文手写字体）与 **draw.io** 专业架构图；导出时自动生成内嵌原始场景元数据的 `.drawio.svg` / `.excalidraw.svg` 矢量图，再次导入 Cairn 可 100% 恢复可编辑画板状态。
- **全功能图片灯箱与排版增强**：支持拖拽调整图片宽度比例（持久化为标准 `<img width="60%">`）、点击或空格键呼出高清灯箱（滚轮/触控板以光标为中心平滑缩放 `0.25x–5x`、旋转、一键复制图片与原图下载）。
- **左右分屏双工作区（Split-Pane）**：按住 `Alt / Option` 点击任意文档或表格（或按 `Ctrl/⌘ + Shift + \`）即可在右侧分屏并排打开，支持自由拖拽分割条、面板互换、URL `?split=` 状态保持与双编辑器完全独立焦点/大纲追踪。

### 2. Notion 级「无限嵌套页面」组织、标签与模板中心
- **万物皆页面（Everything is a Page）**：统一 `doc` 与 `table` 节点模型，任意文档或多维表格下均可直接挂载无限层级子文档或子表格，搭配图标（2000+ Lucide 图标、Emoji 中文搜索或自定义图片）、多标签（`#tag`）与自定义 Frontmatter 属性栏。
- **永不失效的双链与反向链接**：输入 `[[`（或中文 `【【`）即时检索并关联任意文档、表格或记录子文档；按唯一 ID 绑定，移动跨库不失效，重命名自动同步引用文本，并在页尾/页头展示带上下文摘要的反向链接。
- **三类模板中心（Template Center）**：内置 7 套精选工程与效率模板（会议纪要、技术 RFC、项目周报、读书笔记、项目排期表、个人收支台账、任务执行记录模板），支持将任意现有文档或多维表格（含全部字段、公式、7 类视图与示例行）一键沉淀为自定义模板，支持 `{{date}}` / `{{weekday}}` / `{{title}}` 动态变量展开。

### 3. 全栈 7 视图多维表格与「记录即文档」
- **20 种字段与同构公式引擎**：涵盖基础输入字段、自动编号、创建/修改时间、单/双向关联、查找引用（Lookup）、汇总（Rollup）以及前后端 100% 同构的 **Formula 公式引擎**（支持 `IF`、`SWITCH`、`DATEADD`、`DAYS`、`HAS` 等函数，服务端可直接执行公式筛选、排序与 CSV 计算值导出）。
- **7 类专业交互视图**：
  - **表格视图（Grid）**：Canvas 虚拟滚动、列冻结、多级分组、汇总统计栏、填充柄与 Excel 双向复制粘贴；
  - **看板视图（Kanban）**：按单选或公式字段分栏卡片，拖拽流转状态；
  - **画册视图（Gallery）**：以附件图片作为卡片封面网格展示；
  - **日历视图（Calendar）** 与 **甘特排期视图（Gantt）**：拖拽改期、拉动工期、进度填充与前置任务依赖箭头；
  - **公开收集表单视图（Form `/f/:token`）**：可视化三栏设计器，支持条件显隐逻辑（`show_if`）、密码保护、截止时间、份数上限、单 IP 限流、防刷蜜罐与 HMAC 附件上传凭证；访客端严格**只写不读**，绝不泄露任何已有表内记录，提交后通过 SSE 实时推入表格并可自动按默认模板初始化记录正文；
  - **统计图表仪表盘视图（Chart）**：零第三方图表库依赖的 12 栅格响应式 SVG 统计看板（支持数字指标卡、柱状图、堆叠柱图、条形图、折线图、面积趋势图、环形图、饼图与漏斗转化图），支持悬停提示、点击下钻明细抽屉、导出 SVG / 高清 PNG，并可直接通过 ` ```table ` 嵌入文档与公开分享页。
- **「记录即文档」与「左表右文」联动模式**：每条表格记录均可拥有独立的完整 Markdown 正文文档（支持在抽屉、居中弹窗、全屏页面或表格页顶栏 **`分屏正文`** 模式下打开：左侧点击或键盘上下切换任意行，右侧 60fps 实时联动切换对应记录的 Markdown 文档）。
- **实时多端协同与离线队列**：内置 `/api/events` SSE 实时流（多窗口/多设备文档三路行级合并 `merge3` 与表格增量 `table.ops` 同步）以及 IndexedDB 持久化离线队列（断网编辑不丢失，恢复联网后凭 `batch_id` 幂等重放）。

### 4. 文档站级公开分享、自定义短链与 AI 读取
- **文档站体验**：知识库可指定导读首页（`home_doc_id`），公开分享支持语义化短链别名（`/s/engineering-handbook`）、分享范围内极速全文搜索（`Ctrl/⌘ + K`，同时检索文档与可见表格记录）、可折叠目录树、章节大纲与上下篇导航。
- **服务端零信任视图裁剪**：限定视图分享及分享文档内嵌表格均在服务端先执行同构公式/关联过滤与排序，再彻底剥离隐藏列与私有筛选字面量。
- **按需 SEO 与大模型协议**：默认 `noindex, nofollow` 且根路径 `/sitemap.xml` 与 `/llms.txt` 默认关闭（可在「设置 → 安全与认证」中显式开启公开站点索引汇总）；每个公开分享均支持追加 `.md`、`Accept: text/markdown` 请求头及 `/s/{token}/llms.txt`、`/s/{token}/llms-full.txt`。

### 5. 多用户工作空间隔离、知识库级协同与纵深安全体系
- **多用户账号体系与按需开放注册**：支持通过环境变量 `QINGJIAN_ADMIN_USER` / `QINGJIAN_ADMIN_PASSWORD` 引导初始系统管理员，默认关闭开放注册（可通过 `QINGJIAN_ALLOW_REGISTER=1` 或管理员在「设置 → 用户管理」中随时开关自助注册，也可直接后台创建、启停、重置用户密码）。禁用用户后，其全部活跃网页会话、远程 MCP 密钥与剪藏凭证**即时失效**。
- **零越权工作空间隔离与站内知识库协同**：每个用户的知识库、文档、多维表格、全文检索、标签、置顶、双链反链、个人模板、回收站、MCP 密钥、网页剪藏目标及 `/api/events` SSE 推送默认 100% 物理隔离；知识库所有者可随时将站内成员添加为 **`editor`（可读写编辑）** 或 **`viewer`（只读检索与导出）** 协作者，实现轻量高效的团队与家庭共享协同。
- **每用户独立多因素与无密码认证**：每位用户均可独立绑定 **WebAuthn Passkey**（Touch ID / Face ID / Windows Hello / YubiKey，纯 Go 标准库实现 ES256 / EdDSA / RS256 验签与克隆计数器检测）与 **RFC 6238 TOTP 两步验证**（纯前端本地生成 SVG 二维码 + 8 个一次性恢复码），并独立管理个人资料、密码与活跃设备会话。
- **严格作用域附件鉴权（Scoped Attachment Auth）**：彻底封堵未授权与跨租户附件直链枚举访问——`GET /files/{id}/{name}` 仅对附件上传者本人、拥有引用该附件知识库 `viewer`+ 权限的协作者（含对应的 MCP/剪藏凭证）、活跃表单上传预览凭证或**当前处于启用状态且引用了该附件的公开分享访客**放行；跨用户未授权访问或关闭分享后外部直链均立即返回 `403 Forbidden`。
- **S3 / WebDAV / 本地目录 AES-256-GCM 自动增量热备份**：系统管理员专享运维能力，基于 `VACUUM INTO` 在线一致性快照 + SHA-256 附件块级增量去重 + `CAIRNENC1` 流式分块认证加密（PBKDF2-SHA256 20 万次迭代 + 64 KiB AAD 绑定帧 + 防截断 EOF 标签），支持定时自动备份、快照保留数自动清理与**不停机在线校验恢复**。

需求背景与演进规划详见 [docs/PRD.md](docs/PRD.md)。

---

## 🚀 快速部署

每当推送 `v*` 版本标签时，GitHub Actions（[`.github/workflows/docker.yml`](.github/workflows/docker.yml)）会自动交叉构建 `linux/amd64` 与 `linux/arm64` 多架构极简镜像：

| 镜像仓库 | 镜像地址 | 说明 |
| :--- | :--- | :--- |
| **GitHub Container Registry** | `ghcr.io/sunxin121/cairn` | 默认自动发布，支持 `latest`、`x.y.z`、`x.y`、`sha-*` 标签 |
| **Docker Hub** | `<用户名>/cairn` | 仓库配置 `DOCKERHUB_USERNAME` 与 `DOCKERHUB_TOKEN` 后自动同步推送 |

### 方式一：Docker Compose（推荐生产环境）

```bash
mkdir cairn && cd cairn
curl -fsSLO https://raw.githubusercontent.com/SunXin121/cairn/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/SunXin121/cairn/main/.env.example -o .env

# 编辑 .env，至少将 QINGJIAN_ADMIN_PASSWORD 修改为高强度密码（或留空由首次启动生成后在网页端在线修改）
vim .env

docker compose pull
docker compose up -d
```

> [!IMPORTANT]
> 默认仅绑定本机回环地址 `127.0.0.1:8080`。由于登录凭证与 WebAuthn Passkey 依赖安全上下文，**请勿在公网使用明文 HTTP 直接暴露服务**，务必在前端配置支持 HTTPS 的反向代理，并在 `.env` 中保持 `QINGJIAN_TRUST_PROXY=1`。

<details>
<summary><b>展开查看 Caddy / Nginx HTTPS 反向代理配置示例</b></summary>

**Caddy（自动签发 HTTPS 证书）：**

```caddyfile
note.example.com {
	encode zstd gzip
	request_body {
		max_size 120MB
	}
	reverse_proxy 127.0.0.1:8080
}
```

**Nginx：**

```nginx
server {
    listen 443 ssl http2;
    server_name note.example.com;
    # ssl_certificate / ssl_certificate_key ...
    client_max_body_size 120m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off; # 保障 /api/events SSE 实时同步低延迟推送
    }
}
```

</details>

### 方式二：Docker 单命令本机快速体验

```bash
docker run -d \
  --name cairn \
  -p 127.0.0.1:8080:8080 \
  -e QINGJIAN_ADMIN_PASSWORD="change-me-please" \
  -v "$(pwd)/data:/data" \
  --restart unless-stopped \
  ghcr.io/sunxin121/cairn:latest
```

启动后浏览器访问 `http://127.0.0.1:8080` 即可登录使用。

### 方式三：源码编译单二进制运行

需要 Go 1.26+ 与 Node.js 22.18+：

```bash
git clone https://github.com/SunXin121/cairn.git
cd cairn
make build
QINGJIAN_ADMIN_PASSWORD="change-me-please" ./bin/qingjian
```

---

## 🧩 网页剪藏扩展

Cairn 提供支持 **Chrome / Edge / Brave / Arc** 与 **Firefox** 的浏览器网页剪藏扩展，通过原生 `/api/clip/*` Bearer 接口（支持最小权限专用剪藏密钥 `clipper:write`）无需打开知识库页面即可一键将网页正文、选区、图片或视频字幕直接归档至指定知识库或任意父文档下。

- **开箱即用安装包**：前往 [GitHub Releases](https://github.com/SunXin121/cairn/releases) 下载最新版本的 `cairn-web-clipper-chromium-v*.zip`（Chromium 内核加载解压目录）或 `cairn-web-clipper-firefox-v*.zip`（Firefox 载入附加组件）。每次发布 `v*` 标签时由 [`.github/workflows/extension.yml`](.github/workflows/extension.yml) 自动构建校验。
- **25+ 站点深度专用适配**：内置微信公众号、知乎、小红书、掘金、少数派、豆瓣、即刻、雪球、V2EX、小宇宙、BOSS 直聘、GitHub、Hacker News、Reddit、X / Twitter、Medium、Substack、LinkedIn、Threads、Bluesky、Facebook、Instagram，以及 **YouTube / Bilibili 视频章节与时间轴字幕**提取器。
- **本地化图片归档与乐观锁防冲突**：支持整页提取、悬停交互式区域点选（键盘方向键缩放层级）、右键冻结选区剪藏、右键单图归档；正文中的外链图片会自动下载转存为 Cairn 本地 SHA-256 去重附件，并在 `PATCH /api/clip/docs/{id}` 时通过 `base_rev` 乐观锁保护用户在 Cairn 中的手动编辑不被覆盖。

详细安装步骤、认证机制与站点适配清单见 **[extension/README.md](extension/README.md)**。

---

## 🤖 私有远程 MCP 与 AI 接入

Cairn 原生内置 `/mcp` **Streamable HTTP** 服务端，可在「设置 → MCP 与剪藏密钥」中统一管理客户端授权：

1. **两种安全认证方式**：
   - **OAuth 2.1 + PKCE 动态授权**：支持兼容远程 MCP OAuth 发现协议（`/.well-known/oauth-authorization-server`）的客户端直接在浏览器弹窗确认权限范围后接入。
   - **细粒度可撤销 API Key**：一键签发 `qj_...` 密钥，支持按客户端勾选最小权限集合：
     - `clipper:write`：仅限浏览器网页剪藏扩展写入剪藏文档与上传图片，无法读取或检索既有私有笔记；
     - `mcp:read`：全文检索（含文档与多维表格记录）、目录树读取、文档分段有界读取、多维表格 Schema 读取（`get_table_schema`）、服务端公式/过滤查询（`query_table_records`）及记录正文读取（`get_record_doc`）；
     - `mcp:write`：文档创建/乐观锁更新，以及多维表格全生命周期结构化操作（`create_table`、`manage_table_fields`、`create_table_records`、`update_table_records`、`upsert_record_doc`）；
     - `mcp:trash`：将文档、表格或指定表格记录（`delete_table_records`）安全移除（文档/表格支持 30 天回收站无损恢复）。
2. **通用客户端配置示例（Claude / Cursor / MCP Inspector）**：

```json
{
  "mcpServers": {
    "cairn": {
      "url": "https://note.example.com/mcp",
      "headers": {
        "Authorization": "Bearer qj_your_api_key_here"
      }
    }
  }
}
```

---

## ⚙️ 环境变量配置

> [!NOTE]
> 为保证已有部署平滑升级与历史数据完全兼容，环境变量前缀（`QINGJIAN_*`）、默认数据库文件名（`qingjian.db`）与 API 密钥前缀（`qj_`）保持不变。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `QINGJIAN_ADMIN_USER` | `admin` | 初始系统管理员用户名（需为 2–32 位字母、数字或 `_ . -`） |
| `QINGJIAN_ADMIN_PASSWORD` | `（空）` | 初始系统管理员密码。设置后该初始管理员密码由环境变量锁定；留空且数据库尚无用户时，首次启动会自动生成 16 位随机密码并与用户名一并输出至启动日志，支持登录后在线修改密码 |
| `QINGJIAN_ALLOW_REGISTER` | `（空，默认关闭）` | 是否默认开放新用户自助注册（`1` / `true` 开启，`0` / `false` 关闭）；管理员登录后也可在系统设置中动态覆盖此开关 |
| `QINGJIAN_ADDR` | `:8080` | HTTP 监听地址 |
| `QINGJIAN_DATA` | `./data` | 持久化数据目录路径 |
| `QINGJIAN_MAX_UPLOAD_MB` | `100` | 单个上传附件大小上限（MB） |
| `QINGJIAN_TRUST_PROXY` | `（空）` | 部署在反向代理后方时设为 `1`，用于正确识别客户端真实 IP、WebAuthn Origin 与 HTTPS 协议头 |
| `QINGJIAN_TRASH_DAYS` | `30` | 回收站自动清理保留天数 |
| `QINGJIAN_DRAWIO_URL` | `https://embed.diagrams.net/` | draw.io 嵌入式编辑器地址，可替换为自建实例地址 |
| `QINGJIAN_DRAWIO_DIR` | `（空）` | 本地 draw.io 静态文件目录，设置后由 Cairn 在 `/drawio/` 下托管，实现完全离线绘图 |
| `QINGJIAN_EXCALIDRAW_URL` | `（CDN 默认地址）` | 自定义 Excalidraw 字体与静态资源根路径 |
| `QINGJIAN_EXCALIDRAW_DIR` | `（空）` | 本地 Excalidraw 静态资源目录，设置后由 Cairn 在 `/excalidraw-assets/` 下离线提供 |

---

## 💾 云端加密热备份与离线绘图

### 数据目录与云端自动增量加密热备份
所有本机持久化状态均收敛在单一 `data/` 目录下：

```text
data/
├── qingjian.db       # SQLite 数据库（文档、多维表格、记录子文档、模板、版本历史、会话与全文索引）
└── files/            # 上传附件与剪藏图片，按 SHA-256 分片目录去重存储
```

可在「设置 → 云端备份」中配置零停机热备份与一键恢复：
- **本机一键热快照**：随时点击「下载热快照 (.db)」通过 `VACUUM INTO` 在线导出事务一致的完整单文件 SQLite 数据库，无需中断读写。
- **多目标云端增量备份**：原生纯 Go 支持 **S3 兼容对象存储**（AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS / 腾讯云 COS，内置 AWS Signature V4）、**WebDAV**（坚果云 / Nextcloud / 群晖 Synology / OpenList）以及 **本地 NAS 挂载目录**；支持每 6 小时 / 每日 / 每周定时自动执行与历史快照份数保留清理，附件按 SHA-256 跨快照增量去重上传。
- **AES-256-GCM 端到端信封加密（`CAIRNENC1`）**：开启后所有数据库快照与去重附件块在离开服务器前均经 PBKDF2-SHA256 派生密钥与 64 KiB 分块认证加密，防篡改、防截断；支持在网页端选择任意历史快照时间点执行 `PRAGMA integrity_check` 与附件哈希核验后**不停机在线恢复**。
- **无损开放归档与孤立附件清理**：支持整库导出标准 Markdown + 双向可编辑 `.drawio.svg` / `.excalidraw.svg` + CSV + `.cairn/` 结构化元数据 ZIP（再次导入 Cairn 100% 还原目录树、双链、多维表格公式/视图及记录子文档）；可在「设置 → 存储空间」一键清理未被现存文档、历史版本和回收站引用的孤立附件。

### draw.io / Excalidraw 完全离线化
- **draw.io**：默认加载官方 `embed.diagrams.net`（图表数据仅通过浏览器 `postMessage` 与你的 Cairn 实例本地交互，不上传第三方服务器）。如需纯内网离线运行，从 [jgraph/drawio releases](https://github.com/jgraph/drawio/releases) 下载 `draw.war` 解压至 `./drawio`，挂载进容器并设置 `QINGJIAN_DRAWIO_DIR=/drawio` 即可。
- **Excalidraw**：默认按需从 CDN 加载中文手写分片字体以保持单二进制体积精简；纯内网环境可将 `@excalidraw/excalidraw/dist/prod` 目录挂载进容器并设置 `QINGJIAN_EXCALIDRAW_DIR`。

---

## 🛠️ 本地开发

仅需 **Go 1.26+** 与 **Node.js 22.18+**（支持 Node 22 / 24，统一使用标准 `npm` 工具链，无需安装任何额外包管理器）。

```bash
# 安装前端与浏览器扩展依赖
cd web && npm ci && cd ..
cd extension && npm ci && cd ..

# 双终端热重载开发
make dev-server     # 终端 1：启动 Go 后端 :8080（默认管理密码 dev）
make dev-web        # 终端 2：启动 Vite 前端 :5173（自动代理 API 至 :8080）

# 构建与质量门禁
make build          # 构建前端预压缩资源并编译单二进制 bin/qingjian
make test           # 运行 Go 服务端与前端 Vitest 单元测试
make lint           # 运行 gofmt、go vet、TypeScript 类型检查与零警告 ESLint

# 浏览器剪藏扩展验证与双内核打包
cd extension && npm test && npm run build && npm run build:firefox
```

架构目录概览：

```text
cmd/qingjian/        单二进制入口、环境变量装配与内置 -healthcheck 探针
internal/server/     HTTP API、WebAuthn/TOTP/会话鉴权、SQLite 读写分离池、CJK FTS5 检索、
                     同构多维表格计算引擎、只写公开表单、模板中心、远程 MCP、剪藏接口与 S3/WebDAV 加密热备份
web/                 React 19 + TypeScript + Tailwind CSS v4 + Vite 前端（预压缩后通过 embed.FS 嵌入）
  src/auth/          WebAuthn Passkey 浏览器桥接与零网络依赖纯 TS 离线二维码 SVG 生成器
  src/editor/        ProseMirror 所见即所得 + CodeMirror 6 源码/分栏编辑器、Mermaid/Excalidraw/draw.io、灯箱
  src/table/         多维表格模型、同构公式引擎、7 类视图（网格/看板/画册/日历/甘特/公开表单/SVG 统计图表）、记录即文档
  src/workspace/     左右分屏双工作区（Split-Pane）、拖拽分割条与 URL ?split= 状态同步
  src/components/    通用 UI 组件、模板中心、零编辑器分享渲染器（ShareMarkdownView）、安全与云备份设置面板
  src/pages/         首页 / 知识库 / 文档 / 多维表格（含左表右文联动）/ 公开分享 / 公开填表 / 设置 / 回收站 / 登录
extension/           Chrome / Edge / Firefox 网页剪藏扩展（原生 /api/clip 协议）与自动化测试套件
docs/                产品需求文档（PRD.md）与工程维护约定（maintenance.md）
```

工程分层、CSS 架构与验证规范请查阅 [docs/maintenance.md](docs/maintenance.md)。

---

## 🔒 安全说明

- **多因素认证、会话管控与防跨站保护**：支持密码 + TOTP 两步验证或抗钓鱼 WebAuthn Passkey 登录，会话持久化于服务端 `sessions` 表并支持逐设备吊销；所有状态修改请求强制校验 `Origin` 头阻断跨站伪造。
- **服务端同构视图裁剪与严格只写表单**：限定视图分享及分享文档内嵌多维表格均在服务端执行同构公式/关联记录过滤与隐藏字段剥离；公开收集表单（`/f/:token`）物理隔离所有读取查询路径，天然杜绝表内既有数据越权泄露。
- **严格作用域附件鉴权与沙箱隔离**：`GET /files/{id}/{name}` 强制校验管理员会话、授权 API 密钥、活跃表单上传凭证或引用该附件的启用中公开分享作用域，未授权请求一律返回 `403 Forbidden`，关闭分享后相关附件外部访问即时失效；所有附件响应附带 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`。
- **严格页面 CSP 与反代限流**：主应用启用严格 Content-Security-Policy（禁止内联脚本，TOTP 二维码纯本地 SVG 渲染零外发）；登录、分享密码、Passkey 与公开表单提交均按 IP 限流，开启 `QINGJIAN_TRUST_PROXY=1` 时取 `X-Forwarded-For` 末尾可信代理观测地址。

---

## 📄 许可证

浏览器剪藏扩展（`extension/`）的上游源码及适配修改遵循 **AGPL-3.0-only** 许可证，详见 [`extension/vendor/edgeever/LICENSE`](extension/vendor/edgeever/LICENSE) 与 [`extension/MODIFICATIONS.md`](extension/MODIFICATIONS.md)。根项目其余代码目前尚未声明开源许可证（扩展的许可证不自动延伸至根项目其余代码，正式授权方式由版权人另行确定与发布）。
