import { api } from './api'
import { newId, type Op } from './table/types'

function dayOffset(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Creates a ready-to-explore sample knowledge base showcasing WYSIWYG Markdown,
 * callouts, Mermaid diagrams, `[[` bidirectional links, and a multi-view Bitable.
 */
export async function createSampleKnowledgeBase(): Promise<{ repoId: string; welcomeDocId: string }> {
  const repo = await api.createRepo('Cairn 快速上手指南', '示例知识库：包含 Markdown 绘图、双链笔记与多维表格排期看板，可随时自由修改或删除。', 'lucide:compass')
  const folder = await api.createNode(repo.id, null, 'doc', '示例文档与表格')

  // 1. Create a sample multi-dimensional table (Bitable)
  const tableNode = await api.createNode(repo.id, folder.id, 'table', '项目迭代与排期表')
  const tbl = await api.table(tableNode.id)
  const fTitle = tbl.fields[0]
  const fStatus = tbl.fields[1]
  const fStart = tbl.fields[2]
  const statusChoices = (fStatus.options as any)?.choices ?? []
  const cTodo = statusChoices[0]?.id
  const cDoing = statusChoices[1]?.id
  const cDone = statusChoices[2]?.id

  const fModule = newId()
  const fProgress = newId()
  const fPriority = newId()
  const fEnd = newId()
  const fDep = newId()

  const mEditor = newId()
  const mTable = newId()
  const mClip = newId()

  const r1 = newId()
  const r2 = newId()
  const r3 = newId()
  const r4 = newId()

  const gridView = tbl.views[0]
  const kanbanView = newId()
  const ganttView = newId()

  const ops: Op[] = [
    // Remove blank starter records
    ...tbl.records.map((r): Op => ({ op: 'record.delete', id: r.id })),
    // Rename starter fields & add rich fields
    { op: 'field.update', id: fTitle.id, name: '里程碑事项' },
    { op: 'field.update', id: fStart.id, name: '开始日期' },
    {
      op: 'field.create',
      id: fModule,
      name: '所属模块',
      type: 'multiselect',
      sort: 2.5,
      options: {
        choices: [
          { id: mEditor, name: '编辑器', color: 3 },
          { id: mTable, name: '多维表格', color: 1 },
          { id: mClip, name: '网页剪藏', color: 5 },
        ],
      },
    },
    { op: 'field.create', id: fProgress, name: '完成进度', type: 'progress', sort: 2.7, options: {} },
    { op: 'field.create', id: fPriority, name: '优先级', type: 'rating', sort: 2.8, options: { max: 5 } },
    { op: 'field.create', id: fEnd, name: '截止日期', type: 'date', sort: 3.5, options: {} },
    { op: 'field.create', id: fDep, name: '前置任务', type: 'link', sort: 4, options: { table: tableNode.id, multiple: true } },

    // Sample records
    {
      op: 'record.create',
      id: r1,
      seq: 1,
      sort: 1,
      data: {
        [fTitle.id]: '熟悉 Markdown 斜杠菜单与图表绘制',
        ...(cDone ? { [fStatus.id]: cDone } : {}),
        [fModule]: [mEditor],
        [fProgress]: 1,
        [fPriority]: 5,
        [fStart.id]: dayOffset(-4),
        [fEnd]: dayOffset(-2),
      },
    },
    {
      op: 'record.create',
      id: r2,
      seq: 2,
      sort: 2,
      data: {
        [fTitle.id]: '用 [[ 双链建立个人知识卡片网络',
        ...(cDoing ? { [fStatus.id]: cDoing } : {}),
        [fModule]: [mEditor, mTable],
        [fProgress]: 0.75,
        [fPriority]: 4,
        [fStart.id]: dayOffset(-1),
        [fEnd]: dayOffset(2),
        [fDep]: [r1],
      },
    },
    {
      op: 'record.create',
      id: r3,
      seq: 3,
      sort: 3,
      data: {
        [fTitle.id]: '配置浏览器网页剪藏与远程 MCP 密钥',
        ...(cDoing ? { [fStatus.id]: cDoing } : {}),
        [fModule]: [mClip],
        [fProgress]: 0.5,
        [fPriority]: 4,
        [fStart.id]: dayOffset(0),
        [fEnd]: dayOffset(4),
        [fDep]: [r1],
      },
    },
    {
      op: 'record.create',
      id: r4,
      seq: 4,
      sort: 4,
      data: {
        [fTitle.id]: '定期导出标准 Markdown + CSV 离线归档',
        ...(cTodo ? { [fStatus.id]: cTodo } : {}),
        [fModule]: [mEditor, mTable],
        [fProgress]: 0.2,
        [fPriority]: 3,
        [fStart.id]: dayOffset(5),
        [fEnd]: dayOffset(8),
        [fDep]: [r2, r3],
      },
    },

    // Configure Grid, Kanban, and Gantt views
    {
      op: 'view.update',
      id: gridView.id,
      name: '全部事项',
      config: { groups: [{ field: fStatus.id }], summary: { [fProgress]: 'avg' } },
    },
    {
      op: 'view.create',
      id: kanbanView,
      name: '状态看板',
      type: 'kanban',
      sort: 2,
      config: { kanbanField: fStatus.id },
    },
    {
      op: 'view.create',
      id: ganttView,
      name: '排期甘特图',
      type: 'gantt',
      sort: 3,
      config: {
        dateField: fStart.id,
        endField: fEnd,
        colorField: fStatus.id,
        progressField: fProgress,
        depField: fDep,
        ganttScale: 'day',
      },
    },
  ]
  await api.tableOps(tableNode.id, ops)

  // 2. Create the welcome document linking to and embedding the sample Bitable
  const welcomeMd = `> [!INFO] 欢迎来到 Cairn
> 这是一份自动生成的交互式示例文档。你可以直接在正文中输入文字、选中句子体验**段落格式转换**，或者随时在左侧目录树右键删除本知识库。

## 1. 三秒上手核心手势

- [x] 在空行输入 \`/\` 唤起块菜单：一键插入标题、Mermaid 图表、Excalidraw 手绘画板、draw.io 流程图或嵌入多维表格
- [x] 在正文中输入 \`[[\`（或中文 \`【【\`）随时双向关联任意文档或表格，例如关联本库的 [项目迭代与排期表](/r/${repo.id}/t/${tableNode.id})
- [ ] 按下 \`Ctrl + K\` 打开全局搜索与命令面板（输入 \`>\` 可直接筛选快捷命令）

## 2. 原生文本实时绘图

无需切换外部工具，点击下方流程图即可直接对照源码实时修改：

\`\`\`mermaid
flowchart LR
  Capture["网页剪藏 / 日常速记"] --> Organize["[[ 双向链接与目录树"]
  Organize --> Structure["多维表格视图与甘特排期"]
  Structure --> Share["极速公开分享 / 远程 MCP"]
\`\`\`

## 3. 文档内嵌多维表格

你可以在长文中直接嵌入任意多维表格的指定视图，并与原表保持实时同步：

\`\`\`table
{"tableId":"${tableNode.id}","viewId":"${gridView.id}"}
\`\`\`

> [!FOLD]- 常用效率小贴士（点击展开）
> - **侧边栏调宽与右键**：拖拽左侧边栏右边缘可自由调宽；对着任意文档右键或按 \`F2\` 即可原地改名、创建副本或收藏置顶。
> - **安全剪藏与 AI 接入**：前往左下角「设置 → 网页剪藏 / MCP」可一键签发可随时撤销的专用密钥。
`

  const welcomeDoc = await api.createNode(repo.id, folder.id, 'doc', '欢迎使用 Cairn：3 分钟上手指南', welcomeMd)
  await api.addPin(welcomeDoc.id)
  return { repoId: repo.id, welcomeDocId: welcomeDoc.id }
}
