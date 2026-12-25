import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  api,
  formatSize,
  formatTime,
  type BackupConfig,
  type BackupRun,
  type BackupSchedule,
  type BackupSnapshot,
  type BackupTargetKind,
} from '../../api'
import { Modal, ModalActions, ModalBody, mount, toast } from '../dialog'
import {
  IconCheck,
  IconCloudUpload,
  IconDatabase,
  IconDownload,
  IconLock,
  IconRefresh,
  IconRestore,
} from '../icons'
import { Badge, Button, cn, Input, Loading } from '../ui'

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="animate-rise">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[18px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
        {action}
      </div>
      <div className="mt-4 rounded-xl border border-line-subtle bg-surface px-4 shadow-card md:px-5">{children}</div>
    </section>
  )
}

const TARGET_OPTIONS: { value: BackupTargetKind; label: string; desc: string }[] = [
  { value: 'off', label: '关闭自动云备份', desc: '仅使用本地热快照手动备份' },
  { value: 's3', label: 'S3 兼容对象存储', desc: 'AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS / 腾讯云 COS' },
  { value: 'webdav', label: 'WebDAV 云盘与 NAS', desc: '坚果云 / Nextcloud / 群晖 Synology / OpenList' },
  { value: 'local', label: '本地挂载目录', desc: 'Docker Volume / NFS / SMB 外部磁盘挂载路径' },
]

export default function BackupPanel() {
  const [cfg, setCfg] = useState<BackupConfig | null>(null)
  const [runs, setRuns] = useState<BackupRun[]>([])
  const [snapshots, setSnapshots] = useState<BackupSnapshot[]>([])
  const [loadingSnaps, setLoadingSnaps] = useState(false)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [running, setRunning] = useState(false)
  const [testResult, setTestResult] = useState<string>('')

  const loadSnapshotsAndRuns = useCallback(async (activeTarget?: BackupTargetKind) => {
    const r = await api.backupRuns().catch(() => [])
    setRuns(r)
    if (activeTarget && activeTarget !== 'off') {
      setLoadingSnaps(true)
      try {
        const snaps = await api.backupSnapshots()
        setSnapshots(snaps)
      } catch {
        setSnapshots([])
      } finally {
        setLoadingSnaps(false)
      }
    } else {
      setSnapshots([])
    }
  }, [])

  const loadConfig = useCallback(async () => {
    try {
      const c = await api.backupConfig()
      setCfg(c)
      await loadSnapshotsAndRuns(c.target)
    } catch (e: any) {
      toast(e?.message || '加载备份配置失败')
    }
  }, [loadSnapshotsAndRuns])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  const patch = (p: Partial<BackupConfig>) => {
    setTestResult('')
    setCfg((prev) => (prev ? { ...prev, ...p } : prev))
  }

  const handleSave = async () => {
    if (!cfg) return
    setSaving(true)
    try {
      const saved = await api.saveBackupConfig(cfg)
      // Clear transient secret input strings after save since server masks them with `has_*`
      setCfg({
        ...cfg,
        ...saved,
        target: (saved?.enabled === false ? 'off' : saved?.target || cfg.target) as BackupTargetKind,
        s3_secret_key: '',
        webdav_password: '',
        encryption_password: '',
      })
      toast('云端备份配置已保存')
      await loadSnapshotsAndRuns(cfg.target)
    } catch (e: any) {
      toast(e?.message || '保存备份配置失败')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (!cfg || cfg.target === 'off' || cfg.target === '') return
    setTesting(true)
    setTestResult('')
    try {
      const res = await api.testBackup(cfg)
      const msg = `连通性验证通过${typeof res.latency_ms === 'number' ? ` · 往返耗时 ${res.latency_ms} ms` : ''}`
      setTestResult(msg)
      toast(msg)
    } catch (e: any) {
      toast(e?.message || '存储目标连接测试失败')
    } finally {
      setTesting(false)
    }
  }

  const handleRunNow = async () => {
    if (!cfg || cfg.target === 'off' || cfg.target === '') {
      toast('请先选择并保存云端备份存储目标')
      return
    }
    setRunning(true)
    try {
      // Save latest config first if user changed fields, or run against saved config
      await api.saveBackupConfig(cfg)
      const run = await api.runBackup()
      const parsed = parseRunDetail(run)
      toast(
        `热备份完成！数据库 ${formatSize(parsed.dbBytes || run.size_bytes)}${
          parsed.blobsUploaded !== undefined ? ` · 增量上传附件 ${parsed.blobsUploaded} 份` : ''
        }`,
      )
      await loadConfig()
    } catch (e: any) {
      toast(e?.message || '执行热备份失败')
      await loadSnapshotsAndRuns(cfg.target)
    } finally {
      setRunning(false)
    }
  }

  const openRestoreModal = (snap: BackupSnapshot) => {
    mount((close) => (
      <RestoreSnapshotModal
        snapshot={snap}
        onClose={close}
        onRestored={() => {
          close()
          setTimeout(() => location.reload(), 600)
        }}
      />
    ))
  }

  if (!cfg) return <Loading className="py-12" />
  const isTargetOn = cfg.target !== 'off' && cfg.target !== ''

  return (
    <div className="flex flex-col gap-7">
      {/* 1. Local 1-Click Consistent DB Hot Snapshot */}
      <Panel title="本机数据库一键热快照">
        <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
              <IconDatabase width={15} height={15} className="text-accent" />
              <span>在线一致性 SQLite 快照导出 (VACUUM INTO)</span>
            </div>
            <div className="mt-1 text-[12px] leading-relaxed text-ink-3">
              无需停机或中断正在编辑的文档，服务端自动生成事务一致的完整单文件 SQLite 数据库快照（含所有知识库、文档正文、版本历史与多维表格记录）。
            </div>
          </div>
          <a
            href="/api/backup/download-db"
            download
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-line bg-surface px-3 text-[12.5px] font-medium text-ink no-underline shadow-sm transition-colors hover:border-line-strong hover:bg-hover"
          >
            <IconDownload width={14} height={14} />
            <span>下载热快照 (.db)</span>
          </a>
        </div>
      </Panel>

      {/* 2. Cloud Incremental Encrypted Hot Backup Config */}
      <Panel title="云端增量加密热备份配置">
        <div className="flex flex-col gap-4 py-4">
          {/* Storage Target Selector */}
          <div>
            <label className="mb-1.5 block text-[12.5px] font-semibold text-ink-2">备份存储目标</label>
            <div className="grid gap-2 sm:grid-cols-2">
              {TARGET_OPTIONS.map((opt) => {
                const active = (cfg.target || 'off') === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => patch({ target: opt.value })}
                    className={cn(
                      'flex cursor-pointer flex-col items-start rounded-xl border p-3 text-left transition-all',
                      active
                        ? 'border-accent bg-accent-softer ring-1 ring-accent/30'
                        : 'border-line-subtle bg-surface hover:border-line hover:bg-hover',
                    )}
                  >
                    <span className="text-[13px] font-semibold text-ink">{opt.label}</span>
                    <span className="mt-0.5 text-[11.5px] text-ink-3">{opt.desc}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Target-Specific Connection Form */}
          {cfg.target === 's3' && (
            <div className="grid gap-3 rounded-xl border border-line-subtle bg-inset/50 p-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">S3 Endpoint 地址</label>
                <Input
                  value={cfg.s3_endpoint ?? ''}
                  placeholder="https://<account>.r2.cloudflarestorage.com"
                  onChange={(e) => patch({ s3_endpoint: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Region 区域</label>
                <Input
                  value={cfg.s3_region ?? ''}
                  placeholder="auto 或 us-east-1"
                  onChange={(e) => patch({ s3_region: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Bucket 存储桶名称</label>
                <Input
                  value={cfg.s3_bucket ?? ''}
                  placeholder="cairn-backups"
                  onChange={(e) => patch({ s3_bucket: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">对象路径前缀 (Prefix)</label>
                <Input
                  value={cfg.prefix ?? ''}
                  placeholder="cairn-prod"
                  onChange={(e) => patch({ prefix: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Access Key ID</label>
                <Input
                  value={cfg.s3_access_key ?? ''}
                  placeholder="输入 Access Key"
                  onChange={(e) => patch({ s3_access_key: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Secret Access Key</label>
                <Input
                  type="password"
                  value={cfg.s3_secret_key ?? ''}
                  placeholder={cfg.has_s3_secret ? '已保存密钥（留空保持不变）' : '输入 Secret Key'}
                  onChange={(e) => patch({ s3_secret_key: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-2">
                  <input
                    type="checkbox"
                    checked={Boolean(cfg.s3_force_path_style)}
                    onChange={(e) => patch({ s3_force_path_style: e.target.checked })}
                  />
                  启用 Path-Style 路径访问（MinIO / 自建 S3 存储建议勾选）
                </label>
              </div>
            </div>
          )}

          {cfg.target === 'webdav' && (
            <div className="grid gap-3 rounded-xl border border-line-subtle bg-inset/50 p-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink-2">WebDAV 服务端地址</label>
                <Input
                  value={cfg.webdav_url ?? ''}
                  placeholder="https://dav.jianguoyun.com/dav/"
                  onChange={(e) => patch({ webdav_url: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">WebDAV 账号 / 用户名</label>
                <Input
                  value={cfg.webdav_username ?? ''}
                  placeholder="输入账号邮箱或用户名"
                  onChange={(e) => patch({ webdav_username: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">应用密码 / 授权码</label>
                <Input
                  type="password"
                  value={cfg.webdav_password ?? ''}
                  placeholder={cfg.has_webdav_password ? '已保存密码（留空保持不变）' : '输入 WebDAV 应用密码'}
                  onChange={(e) => patch({ webdav_password: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink-2">远端备份子目录 (Prefix)</label>
                <Input
                  value={cfg.prefix ?? ''}
                  placeholder="cairn-backup"
                  onChange={(e) => patch({ prefix: e.target.value })}
                />
              </div>
            </div>
          )}

          {cfg.target === 'local' && (
            <div className="grid gap-3 rounded-xl border border-line-subtle bg-inset/50 p-4">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">服务器备份目标目录路径</label>
                <Input
                  value={cfg.local_dir ?? ''}
                  placeholder="例如 /mnt/nas/cairn-backup 或 D:\Backups\Cairn"
                  onChange={(e) => patch({ local_dir: e.target.value })}
                />
              </div>
            </div>
          )}

          {isTargetOn && (
            <>
              {/* End-to-End AES-256-GCM Encryption */}
              <div className="rounded-xl border border-line-subtle bg-inset/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-semibold text-ink">
                    <input
                      type="checkbox"
                      checked={Boolean(cfg.encryption_enabled)}
                      onChange={(e) => patch({ encryption_enabled: e.target.checked })}
                    />
                    <IconLock width={14} height={14} className="text-accent" />
                    <span>开启 AES-256-GCM 客户端级信封加密 (CAIRNENC1)</span>
                  </label>
                  {cfg.encryption_enabled && <Badge tone="accent">PBKDF2-SHA256 · 端到端加密</Badge>}
                </div>
                <div className="mt-1 text-[12px] text-ink-3">
                  开启后，数据库快照与所有去重附件块在上传至云端前均使用 AES-256-GCM 分块认证加密；即使云存储桶泄露也无法解密你的笔记。请务必牢记加密密码！
                </div>
                {cfg.encryption_enabled && (
                  <div className="mt-3 max-w-md">
                    <Input
                      type="password"
                      value={cfg.encryption_password ?? ''}
                      placeholder={
                        cfg.has_encryption_password ? '已保存加密主密码（留空保持不变）' : '设置高强度备份加密主密码…'
                      }
                      onChange={(e) => patch({ encryption_password: e.target.value })}
                    />
                  </div>
                )}
              </div>

              {/* Schedule & Retention */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">自动热备份频率</label>
                  <select
                    className="bt-input h-9 w-full"
                    value={cfg.schedule || ''}
                    onChange={(e) => patch({ schedule: e.target.value as BackupSchedule })}
                  >
                    <option value="">仅手动触发</option>
                    <option value="6h">每 6 小时自动增量备份</option>
                    <option value="daily">每日自动增量备份</option>
                    <option value="weekly">每周自动增量备份</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">保留历史快照份数</label>
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    value={cfg.retain_count ?? 14}
                    onChange={(e) => patch({ retain_count: Math.max(1, Math.round(Number(e.target.value) || 14)) })}
                  />
                </div>
              </div>
            </>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center gap-2.5 border-t border-line-subtle pt-3.5">
            <Button variant="primary" loading={saving} onClick={handleSave}>
              保存配置
            </Button>
            {isTargetOn && (
              <>
                <Button loading={testing} onClick={handleTest}>
                  连通性测试
                </Button>
                <Button
                  loading={running}
                  icon={<IconCloudUpload width={15} height={15} className="text-accent" />}
                  onClick={handleRunNow}
                >
                  立即执行热备份
                </Button>
              </>
            )}
            {testResult && (
              <span className="inline-flex items-center gap-1 text-[12px] font-medium text-(--success)">
                <IconCheck width={14} height={14} /> {testResult}
              </span>
            )}
          </div>
        </div>
      </Panel>

      {/* 3. Remote Cloud Snapshots & 1-Click Online Restore */}
      {isTargetOn && (
        <Panel
          title="云端快照时间点与在线恢复"
          action={
            <Button
              size="sm"
              variant="ghost"
              loading={loadingSnaps}
              icon={<IconRefresh width={13} height={13} />}
              onClick={() => void loadSnapshotsAndRuns(cfg.target)}
            >
              刷新列表
            </Button>
          }
        >
          {loadingSnaps ? (
            <Loading className="py-8" />
          ) : snapshots.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-ink-4">
              远端存储尚无快照记录，点击上方「立即执行热备份」创建首个时间点快照
            </div>
          ) : (
            snapshots.map((snap) => (
              <div
                key={snap.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-ink">
                      {new Date(snap.created_at).toLocaleString('zh-CN')}
                    </span>
                    {snap.encrypted && (
                      <Badge tone="accent" className="gap-1">
                        <IconLock width={10} height={10} /> AES-256 已加密
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 text-[11.5px] text-ink-4">
                    <span className="font-mono">{snap.id}</span>
                    <span>数据库 {formatSize(snap.db_bytes)}</span>
                    <span>关联去重附件 {snap.blobs_total} 份</span>
                  </div>
                </div>
                <Button
                  size="sm"
                  icon={<IconRestore width={13} height={13} />}
                  onClick={() => openRestoreModal(snap)}
                >
                  恢复此快照
                </Button>
              </div>
            ))
          )}
        </Panel>
      )}

      {/* 4. Recent Backup Execution History */}
      <Panel title="最近备份运行记录">
        {runs.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">暂无备份执行记录</div>
        ) : (
          runs.slice(0, 20).map((run) => {
            const parsed = parseRunDetail(run)
            const ok = run.status === 'ok' || run.status === 'success'
            const durMs = run.finished_at && run.started_at ? Math.max(0, run.finished_at - run.started_at) : null
            return (
              <div
                key={run.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle py-3 text-[12.5px] last:border-b-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge tone={ok ? 'accent' : run.status === 'running' ? 'neutral' : 'warn'}>
                    {ok ? '成功' : run.status === 'running' ? '进行中' : '失败'}
                  </Badge>
                  <span className="font-medium text-ink">
                    {run.kind === 'scheduled' || run.kind === 'auto' ? '定时自动备份' : '手动热备份'}
                  </span>
                  {run.target && <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink-3">{run.target.toUpperCase()}</span>}
                  {ok && (
                    <span className="text-[12px] text-ink-3">
                      {formatSize(parsed.dbBytes || run.size_bytes)}
                      {parsed.blobsUploaded !== undefined ? ` · 新增附件 ${parsed.blobsUploaded} 份` : ''}
                    </span>
                  )}
                  {!ok && parsed.error && <span className="max-w-md truncate text-[12px] text-danger">{parsed.error}</span>}
                </div>
                <div className="flex shrink-0 items-center gap-3 text-[11.5px] text-ink-4">
                  {durMs !== null && <span className="tabular">{(durMs / 1000).toFixed(1)}s</span>}
                  <span className="tabular">{formatTime(run.started_at)}</span>
                </div>
              </div>
            )
          })
        )}
      </Panel>
    </div>
  )
}

function parseRunDetail(run: BackupRun): { dbBytes?: number; blobsUploaded?: number; error?: string } {
  let d = run.detail
  if (typeof d === 'string' && d.trim().startsWith('{')) {
    try {
      d = JSON.parse(d)
    } catch {
      /* plain string */
    }
  }
  if (d && typeof d === 'object') {
    return {
      dbBytes: typeof d.db_bytes === 'number' ? d.db_bytes : run.db_bytes,
      blobsUploaded: typeof d.blobs_uploaded === 'number' ? d.blobs_uploaded : run.blobs_uploaded,
      error: d.error || run.error,
    }
  }
  return {
    dbBytes: run.db_bytes,
    blobsUploaded: run.blobs_uploaded,
    error: run.error || (run.status !== 'ok' && run.status !== 'success' && typeof d === 'string' ? d : undefined),
  }
}

function RestoreSnapshotModal({
  snapshot,
  onClose,
  onRestored,
}: {
  snapshot: BackupSnapshot
  onClose: () => void
  onRestored: () => void
}) {
  const [pwd, setPwd] = useState('')
  const [confirmWord, setConfirmWord] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (confirmWord.trim().toUpperCase() !== 'RESTORE') return
    setBusy(true)
    try {
      const res = await api.restoreBackup({
        snapshot_id: snapshot.id,
        ...(pwd ? { encryption_password: pwd } : {}),
      })
      toast(
        `快照恢复成功${typeof res.restored_blobs === 'number' ? `（校验并补齐附件 ${res.restored_blobs} 份）` : ''}，正在刷新页面…`,
      )
      onRestored()
    } catch (err: any) {
      toast(err?.message || '快照恢复失败，现有数据未被修改')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="高危操作：从云端快照在线恢复" onClose={onClose}>
      <form onSubmit={submit}>
        <ModalBody className="flex flex-col gap-3.5">
          <div className="rounded-xl border border-[color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] p-3.5 text-[12.5px] leading-relaxed text-ink">
            即将把当前实例恢复至 <strong>{new Date(snapshot.created_at).toLocaleString('zh-CN')}</strong> 的快照（<code>{snapshot.id}</code>）。服务端将在替换前自动执行 <code>PRAGMA integrity_check</code> 与附件 SHA-256 完整性校验，但该时间点之后产生的新增修改将被覆盖。
          </div>

          {snapshot.encrypted && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">
                快照解密密码（留空则尝试使用当前已保存的备份加密密码）
              </label>
              <Input
                type="password"
                value={pwd}
                placeholder="输入该快照创建时的 AES-256 加密密码…"
                onChange={(e) => setPwd(e.target.value)}
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">
              请输入 <code className="font-mono font-bold text-danger">RESTORE</code> 确认执行在线恢复：
            </label>
            <Input
              value={confirmWord}
              placeholder="RESTORE"
              className="font-mono"
              onChange={(e) => setConfirmWord(e.target.value)}
            />
          </div>
        </ModalBody>
        <ModalActions>
          <Button onClick={onClose}>取消</Button>
          <Button
            type="submit"
            variant="danger"
            loading={busy}
            disabled={confirmWord.trim().toUpperCase() !== 'RESTORE'}
          >
            确认在线恢复
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}
