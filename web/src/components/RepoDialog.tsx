import { useRef, useState } from 'react'
import { api, uploadFile, type Repo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot } from '../store'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openMenu, toast } from './dialog'
import { exportMarkdown } from './ExportDialog'
import IconPicker from './IconPicker'
import {
  IconCheck,
  IconDownload,
  IconEdit,
  IconFolder,
  IconLogout,
  IconRestore,
  IconShare,
  IconTrash,
  IconUpload,
  IconUsers,
  RepoMark,
} from './icons'
import { canPickFolder } from './ImportDialog'
import { openRepoMembersDialog } from './RepoMembersDialog'
import { openShareDialog } from './ShareDialog'
import { Button, IconButton, Input, Spinner } from './ui'

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
type RepoDetails = Pick<Repo, 'name' | 'description' | 'icon'>

async function prepareIcon(file: File): Promise<Blob> {
  if (!imageTypes.includes(file.type)) throw new Error('请选择 PNG、JPG、WebP 或 GIF 图片')
  if (file.size > 5 * 1024 * 1024) throw new Error('图片不能超过 5MB')
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('无法读取这张图片')
  }
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法处理图片')
    const side = Math.min(bitmap.width, bitmap.height)
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('无法处理图片'))), 'image/png')
    })
  } finally {
    bitmap.close()
  }
}

function RepoForm({ repo, onDone }: { repo?: Repo; onDone: (value: RepoDetails | null) => void }) {
  const fileInput = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(repo?.name ?? '')
  const [description, setDescription] = useState(repo?.description ?? '')
  const [icon, setIcon] = useState(repo?.icon ?? '')
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const valid = !!name.trim() && !uploading

  const selectIcon = (value: string) => {
    setIcon(value)
    setError('')
  }

  const uploadIcon = async (file: File) => {
    setUploading(true)
    setError('')
    try {
      const image = await prepareIcon(file)
      const attachment = await uploadFile(image, 'knowledge-base-icon.png')
      setIcon(attachment.url)
    } catch (e) {
      setError(e instanceof Error ? e.message : '上传失败')
    } finally {
      setUploading(false)
    }
  }

  return (
    <Modal title={repo ? '编辑知识库' : '新建知识库'} onClose={() => onDone(null)} className="sm:max-w-[440px]">
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          if (valid) onDone({ name: name.trim(), description: description.trim(), icon })
        }}
      >
        <ModalBody className="flex flex-col gap-3.5">
          {/* Unified Icon + Name + Brief Header Card */}
          <div className="flex items-start gap-3 rounded-xl border border-line-subtle bg-inset/45 p-3">
            <div className="flex shrink-0 flex-col items-center gap-1.5">
              <button
                type="button"
                aria-label="上传自定义图标"
                disabled={uploading}
                onClick={() => fileInput.current?.click()}
                className="group relative cursor-pointer rounded-2xl transition-transform duration-150 ease-spring hover:scale-105 active:scale-95 disabled:opacity-50"
              >
                <RepoMark repo={{ id: repo?.id ?? '', name: name || '库', icon }} size={54} className="shadow-sm" />
                <span className="absolute -right-1 -bottom-1 grid size-5.5 place-items-center rounded-full border border-line bg-surface text-ink-2 shadow-xs transition-colors group-hover:border-accent group-hover:text-accent">
                  {uploading ? <Spinner size={11} /> : <IconUpload width={11} height={11} />}
                </span>
              </button>
              {icon && (
                <IconButton
                  size="sm"
                  label="恢复默认图标"
                  disabled={uploading}
                  onClick={() => selectIcon('')}
                  className="size-6 rounded-md md:size-5.5"
                >
                  <IconRestore width={12} height={12} />
                </IconButton>
              )}
              <input
                ref={fileInput}
                type="file"
                accept={imageTypes.join(',')}
                aria-label="上传知识库图标"
                hidden
                disabled={uploading}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) void uploadIcon(file)
                }}
              />
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Input
                autoFocus
                required
                value={name}
                aria-label="知识库名称"
                placeholder="知识库名称，如：产品设计"
                onChange={(e) => setName(e.target.value)}
                className="h-9.5 text-[14.5px] font-semibold"
              />
              <Input
                value={description}
                aria-label="知识库简介"
                placeholder="简介（可选）"
                onChange={(e) => setDescription(e.target.value)}
                className="h-8.5 text-[12.5px]"
              />
            </div>
          </div>

          {error && (
            <p className="m-0 px-1 text-[12px] text-danger" role="alert">
              {error}
            </p>
          )}

          <IconPicker value={icon} disabled={uploading} onSelect={selectIcon} />
        </ModalBody>

        <ModalActions>
          <Button
            type="submit"
            variant="primary"
            disabled={!valid}
            icon={<IconCheck width={14} height={14} />}
          >
            {repo ? '保存' : '创建'}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}

export function editRepoDialog(repo?: Repo): Promise<RepoDetails | null> {
  return new Promise((resolve) => {
    mount((close) => (
      <RepoForm
        repo={repo}
        onDone={(value) => {
          close()
          resolve(value)
        }}
      />
    ))
  })
}

/**
 * Edit / share / import / export / delete menu for a knowledge base.
 */
export function repoMenu(
  el: HTMLElement,
  r: Repo,
  after: () => void,
  onDeleted?: () => void,
  onImport?: (folder: boolean) => void,
) {
  const isViewer = r.role === 'viewer'
  const isCollaborator = Boolean(r.role && r.role !== 'owner')
  openMenu(el, [
    {
      label: '编辑信息',
      icon: <IconEdit />,
      hidden: isViewer,
      onClick: async () => {
        const v = await editRepoDialog(r)
        if (!v) return
        await api.updateRepo(r.id, v)
        after()
      },
    },
    {
      label: '协作成员',
      icon: <IconUsers />,
      onClick: () => openRepoMembersDialog(r, after),
    },
    {
      label: '分享知识库',
      icon: <IconShare />,
      hidden: isViewer,
      onClick: () => openShareDialog({ target_type: 'repo', target_id: r.id, title: r.name }),
    },
    {
      label: '导入 Markdown / ZIP',
      icon: <IconUpload />,
      divider: true,
      hidden: isViewer || !onImport,
      onClick: () => onImport?.(false),
    },
    {
      label: '导入文件夹',
      icon: <IconFolder />,
      hidden: isViewer || !onImport || !canPickFolder,
      onClick: () => onImport?.(true),
    },
    {
      label: '导出 Markdown',
      icon: <IconDownload />,
      divider: isViewer || !onImport,
      onClick: () => exportMarkdown('repo', r.id),
    },
    {
      label: '退出协作',
      icon: <IconLogout />,
      danger: true,
      divider: true,
      hidden: !isCollaborator,
      onClick: async () => {
        if (!(await confirmDialog(`确定退出知识库「${r.name}」的协作吗？`, { danger: true, okText: '退出协作' }))) return
        const uid = getCurrentUserSnapshot()?.id ?? (await api.me()).user?.id
        if (!uid) return
        await api.removeRepoMember(r.id, uid)
        toast('已退出协作')
        after()
        if (onDeleted) onDeleted()
        else emitAppEvent('qj-nav', '/')
      },
    },
    {
      label: '移入回收站',
      icon: <IconTrash />,
      danger: true,
      divider: true,
      hidden: isCollaborator,
      onClick: async () => {
        if (!(await confirmDialog(`确定删除知识库「${r.name}」吗？可在回收站中恢复。`, { danger: true, okText: '删除' }))) return
        await api.deleteRepo(r.id)
        toast('已移入回收站')
        after()
        onDeleted?.()
      },
    },
  ])
}
