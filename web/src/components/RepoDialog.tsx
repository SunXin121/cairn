import { useId, useRef, useState } from 'react'
import { api, uploadFile, type Repo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot } from '../store'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openMenu, toast } from './dialog'
import { Button, Field, Input, Textarea } from './ui'
import { IconDownload, IconEdit, IconFolder, IconLogout, IconShare, IconTrash, IconUpload, IconUsers, RepoMark } from './icons'
import { canPickFolder } from './ImportDialog'
import { openRepoMembersDialog } from './RepoMembersDialog'
import { openShareDialog } from './ShareDialog'
import { exportMarkdown } from './ExportDialog'
import IconPicker from './IconPicker'

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
type RepoDetails = Pick<Repo, 'name' | 'description' | 'icon'>

async function prepareIcon(file: File): Promise<Blob> {
  if (!imageTypes.includes(file.type)) throw new Error('请选择 PNG、JPG、WebP 或 GIF 图片。')
  if (file.size > 5 * 1024 * 1024) throw new Error('图片不能超过 5MB。')
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('无法读取这张图片，请换一张图片。')
  }
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法处理图片，请重试。')
    const side = Math.min(bitmap.width, bitmap.height)
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('无法处理图片，请重试。')), 'image/png')
    })
  } finally {
    bitmap.close()
  }
}

function RepoForm({ repo, onDone }: { repo?: Repo; onDone: (value: RepoDetails | null) => void }) {
  const id = useId()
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
      setError(e instanceof Error ? e.message : '上传失败，请重试。')
    } finally {
      setUploading(false)
    }
  }

  return (
    <Modal title={repo ? '编辑知识库' : '新建知识库'} onClose={() => onDone(null)}>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          if (valid) onDone({ name: name.trim(), description, icon })
        }}
      >
        <ModalBody className="flex flex-col gap-4">
          <Field label="名称">
            <Input autoFocus required value={name} placeholder="例如：读书笔记" onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="flex flex-col gap-2" role="group" aria-labelledby={`${id}-icon-label`} aria-busy={uploading}>
            <div id={`${id}-icon-label`} className="text-[12px] font-medium text-ink-2">
              知识库图标
            </div>
            <div className="flex items-center gap-3 rounded-lg border border-line-subtle bg-inset p-3">
              <RepoMark repo={{ id: repo?.id ?? '', name, icon }} size={48} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" disabled={uploading} loading={uploading} icon={<IconUpload width={13} height={13} />} onClick={() => fileInput.current?.click()}>
                    {uploading ? '上传中…' : '上传图片'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={uploading || !icon} onClick={() => selectIcon('')}>
                    恢复默认
                  </Button>
                </div>
              </div>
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
            {error && (
              <p className="m-0 text-[12px] text-danger" role="alert">
                {error}
              </p>
            )}
            <IconPicker value={icon} disabled={uploading} onSelect={selectIcon} />
          </div>
          <Field label="简介">
            <Textarea rows={3} value={description} placeholder="可选" onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </ModalBody>
        <ModalActions>
          <Button onClick={() => onDone(null)}>取消</Button>
          <Button type="submit" variant="primary" disabled={!valid}>
            {repo ? '保存' : '创建'}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}

export function editRepoDialog(repo?: Repo): Promise<RepoDetails | null> {
  return new Promise((resolve) => {
    mount((close) => <RepoForm repo={repo} onDone={(value) => {
      close()
      resolve(value)
    }} />)
  })
}

/**
 * Edit / share / import / export / delete menu for a knowledge base. The import entries
 * show when `onImport` is given; it must open the file picker right away (user gesture).
 */
export function repoMenu(el: HTMLElement, r: Repo, after: () => void, onDeleted?: () => void, onImport?: (folder: boolean) => void) {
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
    { label: '导入 Markdown / zip', icon: <IconUpload />, divider: true, hidden: isViewer || !onImport, onClick: () => onImport?.(false) },
    { label: '导入文件夹', icon: <IconFolder />, hidden: isViewer || !onImport || !canPickFolder, onClick: () => onImport?.(true) },
    { label: '导出为 Markdown', icon: <IconDownload />, divider: isViewer || !onImport, onClick: () => exportMarkdown('repo', r.id) },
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
      label: '删除知识库',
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
