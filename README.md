<div align="center">

<img src="web/public/favicon.svg" width="76" height="76" alt="Cairn Logo" />

# Cairn

**轻量、自托管的在线知识库**  
原生 Markdown 所见即所得 · 飞书风格多维表格 · 25+ 平台网页剪藏 · 私有远程 MCP

[![CI](https://github.com/SunXin121/qingjian/actions/workflows/ci.yml/badge.svg)](https://github.com/SunXin121/qingjian/actions/workflows/ci.yml)
[![Docker Image](https://github.com/SunXin121/qingjian/actions/workflows/docker.yml/badge.svg)](https://github.com/SunXin121/qingjian/actions/workflows/docker.yml)
[![Web Clipper](https://github.com/SunXin121/qingjian/actions/workflows/extension.yml/badge.svg)](https://github.com/SunXin121/qingjian/actions/workflows/extension.yml)
[![Latest Release](https://img.shields.io/github/v/release/SunXin121/qingjian?label=Release&color=0ea5e9)](https://github.com/SunXin121/qingjian/releases)
[![Docker Pulls](https://img.shields.io/badge/GHCR-ghcr.io%2Fsunxin121%2Fqingjian-0369a1?logo=docker&logoColor=white)](https://github.com/SunXin121/qingjian/pkgs/container/qingjian)
[![Footprint](https://img.shields.io/badge/Scratch_Image-~19.3_MB-0f766e)](Dockerfile)

[界面预览](#-界面预览) · [核心特性](#-核心特性) · [快速部署](#-快速部署) · [网页剪藏](#-网页剪藏扩展) · [远程 MCP](#-私有远程-mcp-与-ai-接入) · [配置参考](#️-环境变量配置) · [备份与离线](#-备份图床与离线扩展) · [本地开发](#️-本地开发)

</div>

<br />

![Cairn 所见即所得 Markdown 编辑器与实时绘图预览](docs/images/editor.webp)

---

## ✨ 为什么选择 Cairn？

| 设计目标 | Cairn 的实现方式 |
| :--- | :--- |
| **极致轻量，单文件交付** | Go 单二进制 + 纯 Go SQLite（WAL 模式）+ 构建期 `gzip -9` 静态预压缩；`FROM scratch` 生产容器镜像仅 **~19.3 MB**，空闲常驻内存约 **20 MB**，低配 VPS 与家庭 NAS 均可轻松常驻。 |
| **原生 Markdown + 多维表格** | 兼顾沉浸式长文写作（Milkdown 所见即所得、双链、LaTeX、六类画板/图表）与结构化数据管理（20 种字段、5 类视图、DAG 脏行增量计算引擎）。 |
| **AI 原生与私有远程 MCP** | 内置标准 `/mcp` Streamable HTTP 服务端，支持带 PKCE 的 OAuth 2.1 动态授权、可撤销 `qj_...` 密钥与乐观锁防覆盖；公开分享原生支持 `.md` 与 `/llms.txt`。 |
| **100% 数据主权，来去自由** | 全部数据仅存于单个 `data/` 目录（`qingjian.db` + SHA-256 去重附件库）；支持 Obsidian 目录/双链导入，以及标准 Markdown + SVG + CSV + 图床外链无损导出。 |

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/bitable-grid.webp" alt="飞书风格多维表格网格视图" />
      <p align="center"><sub><b>多维表格 · 分组网格视图</b>：20 种字段、冻结列、公式推导与底部汇总统计</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/bitable-gantt.webp" alt="多维表格排期甘特图" />
      <p align="center"><sub><b>多维表格 · 甘特排期视图</b>：拖拽改期、状态着色、进度填充与前置任务依赖箭头</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/share-dark.webp" alt="零编辑器极速公开文档站深色模式" />
      <p align="center"><sub><b>文档站级公开分享（深色模式）</b>：零编辑器轻量渲染核、目录检索、大纲与 SEO 支持</sub></p>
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
    Web["桌面 / 移动浏览器 & PWA<br/>(Milkdown 编辑器 · Glide 多维表格)"]
    Clip["浏览器网页剪藏扩展<br/>(Chrome · Edge · Firefox · 25+ 站点适配)"]
    AI["AI Agents (Claude · Cursor)<br/>(/mcp Streamable HTTP · /llms.txt)"]
  end

  subgraph Core["Cairn 单二进制服务 (~19 MB Scratch Image)"]
    Router["鉴权网关 · Origin 校验 · 限流 · 零拷贝 Gzip 静态服务"]
    DocEng["文档引擎<br/>行级 Delta 自动保存 · 历史版本压缩 · 双链与反链摘要"]
    TabEng["多维表格引擎<br/>事务化 Ops · 双向关联同步 · 行级变更历史"]
    ShareEng["公开分享与 SEO 引擎<br/>视图边界裁剪 · OG/JSON-LD · Markdown 内容协商"]
    SearchEng["全文检索与引用追踪<br/>FTS5 混合检索 · 增量脏行索引 · 附件触发器统计"]
  end

  subgraph Storage["单目录持久化 (data/)"]
    DB[("qingjian.db<br/>SQLite WAL")]
    Files[("files/<br/>SHA-256 去重附件库")]
  end

  subgraph Optional["可选外部 / 离线组件"]
    Draw["离线 draw.io / Excalidraw 资源"]
    PUML["PlantUML 渲染容器"]
    Bed["CloudFlare ImgBed 图床导出"]
  end

  Web & Clip & AI --> Router
  Router --> DocEng & TabEng & ShareEng & SearchEng
  DocEng & TabEng & ShareEng & SearchEng --> DB & Files
  Core -.-> Optional
```

---

## 🌟 核心特性

### 1. 所见即所得写作与全能绘图
- **沉浸式编辑器**：原生 Markdown 快捷语法、`/` 斜杠命令菜单、块级拖拽、GFM 表格、任务列表、多语言代码高亮、LaTeX 数学公式，以及长文档行级增量（Line-Delta）自动保存。
- **六位一体图形能力**：内置 **Mermaid**、**Graphviz (DOT)**、**PlantUML** 文本实时绘图，以及 **Excalidraw** 手绘画板（支持中文手写字体）、**draw.io** 专业流程图与**思维导图**。
- **提示块与折叠块**：支持信息、提示、警告、成功、危险及可折叠语法块，底层存储为兼容 GitHub / Obsidian 的 `> [!INFO]` / `> [!FOLD]-` 与原生 `<details>` 标准语法。
- **内容哈希去重附件**：支持剪贴板粘贴、拖拽或菜单上传图片与任意文件，按 SHA-256 自动去重存储。

### 2. 多知识库组织与双向链接
- **多层级目录树**：支持多知识库隔离管理（图标可选全量 Unicode 表情并支持中文检索、Lucide / Tabler / Remix Icon 矢量图标库或自定义上传图片），桌面端拖拽排序、移动端菜单归档。
- **永不失效的双链系统**：输入 `[[`（或中文 `【【`）即时检索并关联任意文档或多维表格，也可直接回车新建目标；按节点唯一 ID 绑定，移动目录不失效，目标改名后引用文本自动同步更新；文末（表格在页头）实时展示带上下文摘要的**反向链接**。

### 3. 飞书风格多维表格（Bitable）
- **20 种字段类型**：文本、多行文本、数字、单选、多选、日期时间、复选框、超链接、附件、评分、进度条、电话、邮箱、自动编号、创建/修改时间，以及**单/双向关联**、**查找引用（Lookup）**、**汇总（Rollup）**与**公式（Formula）**。
- **5 类交互视图**：
  - **表格视图**：列冻结、自由列宽、字段显隐、多级分组、底部统计汇总栏、填充柄、与 Excel 双向复制粘贴。
  - **看板视图**：按单选或公式字段分组卡片，拖拽流转状态。
  - **画册视图**：以附件图片作为卡片封面网格展示。
  - **日历视图**：按起止日期排布日程，支持拖拽改期。
  - **甘特视图**：日 / 周 / 月时间刻度，拖拽条形改期或拉动两端调整工期，支持状态着色、条内进度条与本表关联前置任务的**依赖箭头绘制**。
- **高性能与完备交互**：基于字段依赖 DAG 的脏行增量派生计算，万行级连续单格编辑响应在毫秒级；配备记录详情抽屉（含字段级变更审计历史）、表内搜索（`Ctrl/⌘ + F`）、撤销/重做、CSV / XLSX 导入导出，并可通过 `/` 菜单将指定视图直接嵌入文档正文。

### 4. 文档站级公开分享、SEO 与 AI 读取
- **灵活粒度与权限**：支持将单篇文档、多维表格（可锁定仅公开单一视图并在服务端严格裁剪隐藏字段与过滤条件）、单个分组文件夹或整个知识库生成只读分享链接；支持访问密码（PBKDF2 + 限流保护）、自定义有效期、随时启停或重置令牌。
- **极速零编辑器渲染**：访客端采用轻量只读渲染管线（无需下载重型富文本编辑器核），自带可折叠目录树、目录过滤、章节大纲、上下篇导航与深浅色主题切换。
- **隐私优先的按需 SEO 与 Agent 协议**：默认注入 `noindex, nofollow` 保护私有内容；无密码分享可按需开启搜索引擎收录（自动注入 Open Graph / Twitter Card / JSON-LD 结构化摘要并写入 `/sitemap.xml`），同时支持 URL 追加 `.md`、`Accept: text/markdown` 请求头，以及 `/s/{token}/llms.txt` 与 `/s/{token}/llms-full.txt` 供大模型直接抓取纯净原文。

### 5. 全文搜索、安全网与开放迁移
- **全局秒级检索**：`Ctrl/⌘ + K` 呼出命令与搜索面板，基于 SQLite FTS5 + 增量缓存索引同时检索文档标题、正文及多维表格记录内容，原生优化中文长短词混合匹配。
- **多重数据安全网**：多标签页编辑冲突检测、历史版本快照（支持只读预览、渐进式行/字符级差异对比与一键回滚）、30 天回收站保护。
- **无损导入与导出**：支持批量导入 Markdown、文件夹或 ZIP 包（自动识别 Obsidian `[[双链]]` / `![[嵌入]]`、YAML Front Matter 标题、相对路径图片附件及 GBK 编码）；支持导出单篇 Markdown 或整库 ZIP（画板/流程图/思维导图自动转为矢量 SVG，多维表格导出为 CSV，内部双链转为相对路径），亦可联动图床直接导出外链 Markdown。
- **精致个性化外观**：7 款清爽主题色（默认冰瓷晴蓝）+ 自定义取色、冰瓷 / 纯白双背景质感，深浅色可跟随系统或手动锁定，正文字体（无衬线 / 衬线 / 在线字体）、字号、行高与版心宽度均可微调，并内置 PWA Manifest 支持添加到手机/桌面主屏幕。

需求背景与演进规划详见 [docs/PRD.md](docs/PRD.md)。

---

## 🚀 快速部署

每当推送 `v*` 版本标签时，GitHub Actions（[`.github/workflows/docker.yml`](.github/workflows/docker.yml)）会自动交叉构建 `linux/amd64` 与 `linux/arm64` 多架构极简镜像：

| 镜像仓库 | 镜像地址 | 说明 |
| :--- | :--- | :--- |
| **GitHub Container Registry** | `ghcr.io/sunxin121/qingjian` | 默认自动发布，支持 `latest`、`x.y.z`、`x.y`、`sha-*` 标签 |
| **Docker Hub** | `<用户名>/qingjian` | 仓库配置 `DOCKERHUB_USERNAME` 与 `DOCKERHUB_TOKEN` 后自动同步推送 |

### 方式一：Docker Compose（推荐生产环境）

```bash
mkdir cairn && cd cairn
curl -fsSLO https://raw.githubusercontent.com/SunXin121/qingjian/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/SunXin121/qingjian/main/.env.example -o .env

# 编辑 .env，至少将 QINGJIAN_ADMIN_PASSWORD 修改为高强度密码
vim .env

docker compose pull
docker compose up -d
```

> [!IMPORTANT]
> 默认仅绑定本机回环地址 `127.0.0.1:8080`。由于管理密码通过 HTTP 请求传输，**请勿在公网使用明文 HTTP 直接暴露服务**，务必在前端配置支持 HTTPS 的反向代理，并在 `.env` 中保持 `QINGJIAN_TRUST_PROXY=1`。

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
  ghcr.io/sunxin121/qingjian:latest
```

启动后浏览器访问 `http://127.0.0.1:8080` 即可登录使用。

### 方式三：源码编译单二进制运行

需要 Go 1.26+ 与 Node.js 22.18+：

```bash
git clone https://github.com/SunXin121/qingjian.git
cd qingjian
make build
QINGJIAN_ADMIN_PASSWORD="change-me-please" ./bin/qingjian
```

---

## 🧩 网页剪藏扩展

Cairn 提供基于 EdgeEver 深度适配的浏览器剪藏扩展，支持 **Chrome / Edge / Brave / Arc** 与 **Firefox**，无需打开知识库页面即可一键将网页正文、选区、图片或视频字幕直接归档至指定知识库与分组目录。

- **开箱即用安装包**：前往 [GitHub Releases](https://github.com/SunXin121/qingjian/releases) 下载最新版本的 `cairn-web-clipper-chromium-v*.zip`（Chromium 内核加载解压目录）或 `cairn-web-clipper-firefox-v*.zip`（Firefox 载入附加组件）。每次发布 `v*` 标签时由 [`.github/workflows/extension.yml`](.github/workflows/extension.yml) 自动构建校验。
- **25+ 站点深度专用适配**：内置微信公众号、知乎、小红书、掘金、少数派、豆瓣、即刻、雪球、V2EX、小宇宙、BOSS 直聘、GitHub、Hacker News、Reddit、X / Twitter、Medium、Substack、LinkedIn、Threads、Bluesky、Facebook、Instagram，以及 **YouTube / Bilibili 视频章节与时间轴字幕**提取器。
- **多种采集形态与本地化图片归档**：支持整页提取、悬停交互式区域点选（键盘方向键缩放层级）、右键冻结选区剪藏、右键单图归档；正文中的外链图片会自动下载转存为 Cairn 本地去重附件（自动处理豆瓣/少数派等防盗链 Referer，且在手动编辑冲突时保护用户修改不被覆盖）。

详细安装步骤、认证机制与站点适配清单见 **[extension/README.md](extension/README.md)**。

---

## 🤖 私有远程 MCP 与 AI 接入

Cairn 原生内置 `/mcp` **Streamable HTTP** 服务端，可在「设置 → MCP」中统一管理客户端授权：

1. **两种安全认证方式**：
   - **OAuth 2.1 + PKCE 动态授权**：支持兼容远程 MCP OAuth 发现协议（`/.well-known/oauth-authorization-server`）的客户端直接在浏览器弹窗确认范围后接入。
   - **可随时撤销的 API Key**：一键签发 `qj_...` 密钥，支持按客户端勾选最小权限集合：
     - `mcp:read`：全文搜索、目录树读取、文档分段有界读取、多维表格 SQL 分页查询；
     - `mcp:write`：创建与更新文档/表格（强制基于 `base_updated_at` 乐观锁校验，防止覆盖最新人工编辑）；
     - `mcp:trash`：将节点移入回收站（30 天内可在网页端无损恢复）。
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
> 为保证已有部署平滑升级与历史数据完全兼容，环境变量前缀（`QINGJIAN_*`）、默认数据库文件名（`qingjian.db`）与 MCP 密钥前缀（`qj_`）保持不变。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `QINGJIAN_ADMIN_PASSWORD` | `（空）` | 管理密码。未设置时首次启动会自动生成随机密码并输出至日志；修改密码后所有旧登录会话立即失效 |
| `QINGJIAN_ADDR` | `:8080` | HTTP 监听地址 |
| `QINGJIAN_DATA` | `./data` | 持久化数据目录路径 |
| `QINGJIAN_MAX_UPLOAD_MB` | `100` | 单个上传附件大小上限（MB） |
| `QINGJIAN_TRUST_PROXY` | `（空）` | 部署在反向代理后方时设为 `1`，用于正确识别客户端真实 IP 与 HTTPS 协议头 |
| `QINGJIAN_TRASH_DAYS` | `30` | 回收站自动清理保留天数 |
| `QINGJIAN_DRAWIO_URL` | `https://embed.diagrams.net/` | draw.io 嵌入式编辑器地址，可替换为自建实例地址 |
| `QINGJIAN_DRAWIO_DIR` | `（空）` | 本地 draw.io 静态文件目录，设置后由 Cairn 在 `/drawio/` 下托管，实现完全离线绘图 |
| `QINGJIAN_EXCALIDRAW_URL` | `（CDN 默认地址）` | 自定义 Excalidraw 字体与静态资源根路径 |
| `QINGJIAN_EXCALIDRAW_DIR` | `（空）` | 本地 Excalidraw 静态资源目录，设置后由 Cairn 在 `/excalidraw-assets/` 下离线提供 |
| `QINGJIAN_PLANTUML_URL` | `（空）` | PlantUML 渲染服务内网地址（如 `http://plantuml:8080`）；留空则禁用 PlantUML |

---

## 💾 备份、图床与离线扩展

### 数据目录与在线备份
所有持久化状态均收敛在单一 `data/` 目录下：

```text
data/
├── qingjian.db       # SQLite 数据库（文档、多维表格、目录树、历史版本、分享、全文索引）
└── files/            # 上传附件与剪藏图片，按 SHA-256 分片目录存储
```

- **停机备份 / 迁移**：停止服务后直接复制整个 `data/` 目录即可在新机器原样恢复。
- **不停机热备份**：执行 `sqlite3 data/qingjian.db ".backup backup.db"` 安全导出一致性快照，再将 `backup.db` 与 `data/files/` 一并归档。
- **孤立附件清理**：删除文档中的图片后文件不会立即物理移除（以便历史版本回滚）；可在「设置 → 存储空间」查看未被任何现存文档、历史版本和回收站引用的孤立附件并一键释放磁盘空间。

> [!CAUTION]
> `qingjian.db` 内含管理密码哈希、会话签名密钥与 MCP 凭证哈希，请对备份文件妥善加密保管。

### CloudFlare ImgBed 图床联动
在「设置 → 图床」中填入 [CloudFlare ImgBed](https://cfbed.sanyue.de/) 站点地址及上传认证码 / API Token（支持配置上传渠道、目标目录与命名策略）。开启后导出文档或整库时可勾选**「上传图片到图床」**：正文中引用的附件与画板/思维导图预览图会自动上传并替换为图床外链，且已上传文件会自动记忆避免重复传输。

### draw.io / Excalidraw 完全离线化
- **draw.io**：默认加载官方 `embed.diagrams.net`（图表数据仅通过浏览器 `postMessage` 与你的 Cairn 实例交互，不上传第三方服务器）。如需纯内网离线运行，从 [jgraph/drawio releases](https://github.com/jgraph/drawio/releases) 下载 `draw.war` 解压至 `./drawio`，挂载进容器并设置 `QINGJIAN_DRAWIO_DIR=/drawio` 即可。
- **Excalidraw**：默认按需从 jsDelivr / esm.sh 加载中文手写分片字体以保持单二进制体积精简；纯内网环境可将 `@excalidraw/excalidraw/dist/prod` 目录挂载进容器并设置 `QINGJIAN_EXCALIDRAW_DIR`。

### PlantUML 容器协同
PlantUML 渲染依赖 Java 运行时，默认按需启用：取消 `docker-compose.yml` 中 `plantuml` 服务的注释，并在 `.env` 中设置 `QINGJIAN_PLANTUML_URL=http://plantuml:8080` 后执行 `docker compose up -d`。浏览器仅与 Cairn 通信，无需对外暴露 PlantUML 端口；分享页访客仅可渲染分享文档内已存在的图表源码，杜绝被滥用为公共渲染节点（若中文渲染为方框，可在 PlantUML 镜像中安装 `fonts-noto-cjk`）。

---

## 🛠️ 本地开发

需要 **Go 1.26+** 与 **Node.js 22.18+**（CI 运行于 Node 22）。Web 前端使用 `npm` 与 `web/package-lock.json`；浏览器剪藏扩展使用 **Bun 1.4.4** 与 `extension/bun.lock`（用于自动应用上游 GFM 表格补丁，不可用 npm 替代扩展依赖安装）。

```bash
# 安装前端依赖
cd web && npm ci && cd ..

# 双终端热重载开发
make dev-server     # 终端 1：启动 Go 后端 :8080（默认管理密码 dev）
make dev-web        # 终端 2：启动 Vite 前端 :5173（自动代理 API 至 :8080）

# 构建与质量门禁
make build          # 构建前端预压缩资源并编译单二进制 bin/qingjian
make test           # 运行 Go 服务端与前端 Vitest 单元测试
make lint           # 运行 gofmt、go vet、TypeScript 类型检查与零警告 ESLint
```

架构目录概览：

```text
cmd/qingjian/        单二进制入口、环境变量装配与内置 -healthcheck 探针
internal/server/     HTTP API、鉴权、SQLite 迁移与增量触发器、全文检索、多维表格、分享 SEO、远程 MCP、剪藏接口
web/                 React 19 + TypeScript + Tailwind + Vite 前端（构建产物预压缩后通过 embed.FS 嵌入）
  src/editor/        Milkdown Crepe 编辑器、Mermaid/DOT/PlantUML 预览、Excalidraw/draw.io/思维导图、提示块与详情块
  src/table/         多维表格模型、O(1) 索引与 DAG 脏行增量计算、Glide 网格及看板/画册/日历/甘特视图、XLSX/CSV
  src/components/    通用 UI 组件、零编辑器分享渲染器（ShareMarkdownView）、渐进式版本差异视图（DiffView）
  src/pages/         首页 / 知识库 / 文档 / 多维表格 / 公开分享 / 分享管理 / 设置 / 回收站 / 登录 / OAuth 授权
extension/           Chrome / Edge / Firefox 网页剪藏扩展构建、品牌定制与 Playwright 端到端回归测试
docs/                需求文档（PRD.md）、字体说明（fonts.md）与维护约定（maintenance.md）
```

CSS 迁移规范、模块拆分约定及 Mermaid 依赖兼容说明请查阅 [docs/maintenance.md](docs/maintenance.md)。

---

## 🔒 安全说明

- **认证与防跨站保护**：除登录、健康检查与公开分享只读接口外，所有管理接口均强制校验会话或凭证；所有状态修改请求校验 `Origin` 头阻断跨站伪造。
- **视图级数据边界**：限定视图分享及分享文档内嵌多维表格均在**服务端**执行记录过滤与隐藏字段剥离；服务端尚未实现的表达式/计算字段筛选条件会明确返回 `422` 拒绝而非回退整表，被分享视图删除后立即停止返回数据。
- **附件沙箱隔离**：附件通过 20 位高熵随机 ID 访问，响应强制附带 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`，上传的 SVG / HTML 无法在同源上下文中执行脚本。请注意附件 URL 本身具备访问能力，切勿将私有附件直链公开发布；取消分享后已泄露的直链需通过清理孤立附件彻底失效。
- **严格页面 CSP 与反代限流**：主应用启用严格 Content-Security-Policy（禁止内联脚本，仅允许本站脚本与配置的 draw.io 框架源）；登录与分享密码验证均按 IP 限流，开启 `QINGJIAN_TRUST_PROXY=1` 时取 `X-Forwarded-For` 末尾代理观测地址（多层代理架构请确保内层代理覆盖而非追加该头）。

---

## 📄 许可证

浏览器剪藏扩展（`extension/`）的上游源码及适配修改遵循 **AGPL-3.0-only** 许可证，详见 [`extension/vendor/edgeever/LICENSE`](extension/vendor/edgeever/LICENSE) 与 [`extension/MODIFICATIONS.md`](extension/MODIFICATIONS.md)。根项目其余代码目前尚未声明开源许可证（扩展的许可证不自动延伸至根项目其余代码，正式授权方式由版权人另行确定与发布）。
