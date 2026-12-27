import type { ReactNode } from 'react'
import { Modal, ModalBody, mount } from './dialog'
import { IconDoc, IconKeyboard, IconSearch, IconSplit, IconTable } from './icons'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const MOD = isMac ? '⌘' : 'Ctrl'

interface ShortcutGroup {
  title: string
  icon: ReactNode
  items: { label: string; keys: string[] }[]
}

const GROUPS: ShortcutGroup[] = [
  {
    title: '全局导航',
    icon: <IconSearch width={13.5} height={13.5} />,
    items: [
      { label: '搜索与命令面板', keys: [MOD, 'K'] },
      { label: '仅运行快捷命令', keys: ['>'] },
      { label: '按标签过滤搜索', keys: ['#'] },
      { label: '原地重命名目录项', keys: ['F2'] },
      { label: '快捷键面板', keys: ['?'] },
    ],
  },
  {
    title: '工作区与视图',
    icon: <IconSplit width={13.5} height={13.5} />,
    items: [
      { label: '折叠 / 展开侧边栏', keys: [MOD, '\\'] },
      { label: '开启 / 关闭双栏分屏', keys: [MOD, 'Shift', '\\'] },
      { label: '在右侧分屏打开结果', keys: ['Alt', '↵'] },
      { label: '关闭当前弹窗 / 浮层', keys: ['Esc'] },
    ],
  },
  {
    title: '文档编辑',
    icon: <IconDoc width={13.5} height={13.5} />,
    items: [
      { label: '保存并生成快照', keys: [MOD, 'S'] },
      { label: '切换源码 / 所见即所得', keys: [MOD, '/'] },
      { label: '唤起斜杠块菜单', keys: ['/'] },
      { label: '插入双向页面链接', keys: ['[', '['] },
      { label: '插入高亮提示块', keys: ['>', '[!INFO]'] },
    ],
  },
  {
    title: '多维表格',
    icon: <IconTable width={13.5} height={13.5} />,
    items: [
      { label: '表内搜索高亮', keys: [MOD, 'F'] },
      { label: '撤销 / 重做更改', keys: [MOD, 'Z'] },
      { label: '勾选 / 取消当前行', keys: ['Shift', 'Space'] },
      { label: '展开记录详情卡片', keys: ['Space'] },
    ],
  },
]

function Keycaps({ keys }: { keys: string[] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {keys.map((k, idx) => (
        <kbd
          key={k + idx}
          className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-line bg-raised px-1.5 font-mono text-[11px] leading-none font-semibold text-ink shadow-[0_1.5px_0_0_var(--border-default),inset_0_1px_0_0_rgb(255_255_255/0.18)]"
        >
          {k}
        </kbd>
      ))}
    </span>
  )
}

function ShortcutsModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title={
        <span className="inline-flex items-center gap-2">
          <span className="grid size-6 place-items-center rounded-md bg-accent-soft text-accent">
            <IconKeyboard width={14} height={14} />
          </span>
          <span>快捷键</span>
        </span>
      }
      onClose={onClose}
      wide
      className="sm:max-w-[680px]"
    >
      <ModalBody className="pb-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {GROUPS.map((g) => (
            <section
              key={g.title}
              className="flex flex-col rounded-xl border border-line-subtle bg-inset/45 p-3.5 transition-colors hover:border-line"
            >
              <header className="mb-2.5 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-ink-2">
                <span className="text-accent">{g.icon}</span>
                <span>{g.title}</span>
              </header>
              <div className="flex flex-col divide-y divide-line-subtle/75">
                {g.items.map((it) => (
                  <div key={it.label} className="flex items-center justify-between gap-3 py-2 first:pt-0.5 last:pb-0.5">
                    <span className="truncate text-[12.5px] text-ink-2">{it.label}</span>
                    <Keycaps keys={it.keys} />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </ModalBody>
    </Modal>
  )
}

export function openShortcutsDialog() {
  mount((close) => <ShortcutsModal onClose={close} />)
}
