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
  IconClose,
  IconCloud,
  IconCloudUpload,
  IconDatabase,
  IconDisk,
  IconDownload,
  IconGlobe,
  IconLock,
  IconRefresh,
  IconRestore,
  IconSave,
} from '../icons'
import { Badge, Button, cn, IconButton, Input, Loading, Select, Spinner, Switch, type SelectOption } from '../ui'

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="animate-rise">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[16px] font-semibold tracking-[-0.015em] text-ink">{title}</h2>
        {action}
      </div>
      <div className="mt-3 rounded-2xl border border-line-subtle bg-surface px-4 shadow-card md:px-5">{children}</div>
    </section>
  )
}

const TARGET_OPTIONS: SelectOption<BackupTargetKind>[] = [
  { value: 'off', label: '关闭自动备份', icon: <IconClose width={14} height={14} /> },
  { value: 's3', label: 'S3 对象存储', icon: <IconCloud width={14} height={14} />, description: 'AWS S3 / R2 / MinIO' },
  { value: 'webdav', label: 'WebDAV', icon: <IconGlobe width={14} height={14} />, description: '坚果云 / Nextcloud / NAS' },
  { value: 'local', label: '本地目录', icon: <IconDisk width={14} height={14} />, description: '挂载磁盘或宿主机目录' },
]

const SCHEDULE_OPTIONS: SelectOption<BackupSchedule>[] = [
  { value: '', label: '仅手动触发' },
  { value: '6h', label: '每 6 小时' },
  { value: 'daily', label: '每日自动备份' },
  { value: 'weekly', label: '每周自动备份' },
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
      const msg = `连通正常${typeof res.latency_ms === 'number' ? ` · ${res.latency_ms} ms` : ''}`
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
      toast('请先选择存储目标')
      return
    }
    setRunning(true)
    try {
      await api.saveBackupConfig(cfg)
      const run = await api.runBackup()
      const parsed = parseRunDetail(run)
      toast(
        `热备份完成 · ${formatSize(parsed.dbBytes || run.size_bytes)}${
          parsed.blobsUploaded !== undefined ? ` · 附件 +${parsed.blobsUploaded}` : ''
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
  const normalizedTarget: BackupTargetKind = cfg.target || 'off'
  const normalizedSchedule: BackupSchedule = cfg.schedule === 'manual' ? '' : (cfg.schedule ?? '')

  return (
    <div className="flex flex-col gap-7">
      {/* 1. Local 1-Click Consistent DB Hot Snapshot */}
      <Panel title="本机热快照">
        <div className="flex items-center justify-between gap-3 py-3.5">
          <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <IconDatabase width={15} height={15} className="text-accent" />
            <span>SQLite 数据库快照</span>
          </div>
          <a
            href="/api/backup/download-db"
            download
            aria-label="下载 SQLite 数据库快照 (.db)"
            title="下载 SQLite 数据库快照 (.db)"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink shadow-sm transition-[background-color,border-color,transform] duration-(--dur-fast) hover:border-line-strong hover:bg-hover active:scale-94 md:size-8"
          >
            <IconDownload width={15} height={15} />
          </a>
        </div>
      </Panel>

      {/* 2. Cloud Incremental Encrypted Hot Backup Config */}
      <Panel title="云端增量热备份">
        <div className="flex flex-col gap-4 py-4">
          {/* Storage Target Custom Select */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-[13.5px] font-medium text-ink">存储目标</span>
            <Select<BackupTargetKind>
              aria-label="备份存储目标"
              value={normalizedTarget}
              options={TARGET_OPTIONS}
              onChange={(target) => patch({ target })}
              align="right"
              width={240}
              className="sm:w-56"
            />
          </div>

          {/* Target-Specific Connection Form */}
          {cfg.target === 's3' && (
            <div className="grid gap-3 rounded-2xl border border-line-subtle bg-inset/50 p-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Endpoint</label>
                <Input
                  value={cfg.s3_endpoint ?? ''}
                  placeholder="https://<account>.r2.cloudflarestorage.com"
                  onChange={(e) => patch({ s3_endpoint: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Region</label>
                <Input
                  value={cfg.s3_region ?? ''}
                  placeholder="auto / us-east-1"
                  onChange={(e) => patch({ s3_region: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Bucket</label>
                <Input
                  value={cfg.s3_bucket ?? ''}
                  placeholder="cairn-backups"
                  onChange={(e) => patch({ s3_bucket: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Prefix</label>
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
                  placeholder="Access Key"
                  onChange={(e) => patch({ s3_access_key: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">Secret Access Key</label>
                <Input
                  type="password"
                  value={cfg.s3_secret_key ?? ''}
                  placeholder={cfg.has_s3_secret ? '已保存（留空不变）' : 'Secret Key'}
                  onChange={(e) => patch({ s3_secret_key: e.target.value })}
                />
              </div>
              <div className="flex items-center justify-between pt-1 sm:col-span-2">
                <span className="text-[12.5px] font-medium text-ink-2">Path-Style 路径访问</span>
                <Switch
                  label="Path-Style 路径访问"
                  checked={Boolean(cfg.s3_force_path_style)}
                  onChange={(next) => patch({ s3_force_path_style: next })}
                />
              </div>
            </div>
          )}

          {cfg.target === 'webdav' && (
            <div className="grid gap-3 rounded-2xl border border-line-subtle bg-inset/50 p-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink-2">WebDAV 地址</label>
                <Input
                  value={cfg.webdav_url ?? ''}
                  placeholder="https://dav.jianguoyun.com/dav/"
                  onChange={(e) => patch({ webdav_url: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">账号</label>
                <Input
                  value={cfg.webdav_username ?? ''}
                  placeholder="用户名或邮箱"
                  onChange={(e) => patch({ webdav_username: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-2">应用密码</label>
                <Input
                  type="password"
                  value={cfg.webdav_password ?? ''}
                  placeholder={cfg.has_webdav_password ? '已保存（留空不变）' : '授权密码'}
                  onChange={(e) => patch({ webdav_password: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink-2">远端目录 (Prefix)</label>
                <Input
                  value={cfg.prefix ?? ''}
                  placeholder="cairn-backup"
                  onChange={(e) => patch({ prefix: e.target.value })}
                />
              </div>
            </div>
          )}

          {cfg.target === 'local' && (
            <div className="rounded-2xl border border-line-subtle bg-inset/50 p-4">
              <label className="mb-1 block text-[12px] font-medium text-ink-2">目标路径</label>
              <Input
                value={cfg.local_dir ?? ''}
                placeholder="/mnt/nas/cairn-backup 或 D:\Backups\Cairn"
                onChange={(e) => patch({ local_dir: e.target.value })}
              />
            </div>
          )}

          {isTargetOn && (
            <>
              {/* End-to-End AES-256-GCM Encryption */}
              <div className="rounded-2xl border border-line-subtle bg-inset/50 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
                    <IconLock width={14} height={14} className="text-accent" />
                    <span>AES-256-GCM 端到端加密</span>
                    {cfg.encryption_enabled && <Badge tone="accent">已启用</Badge>}
                  </div>
                  <Switch
                    label="端到端 AES-256-GCM 加密"
                    checked={Boolean(cfg.encryption_enabled)}
                    onChange={(next) => patch({ encryption_enabled: next })}
                  />
                </div>
                {cfg.encryption_enabled && (
                  <div className="mt-3 max-w-md">
                    <Input
                      type="password"
                      value={cfg.encryption_password ?? ''}
                      placeholder={cfg.has_encryption_password ? '已保存加密密码（留空不变）' : '设置加密密码…'}
                      onChange={(e) => patch({ encryption_password: e.target.value })}
                    />
                  </div>
                )}
              </div>

              {/* Schedule & Retention */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">备份频率</label>
                  <Select<BackupSchedule>
                    aria-label="自动热备份频率"
                    value={normalizedSchedule}
                    options={SCHEDULE_OPTIONS}
                    onChange={(schedule) => patch({ schedule })}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">保留快照数</label>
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

          {/* Icon-First Action Capsule */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-3.5">
            <div className="glass-pill inline-flex items-center gap-1 rounded-2xl border border-line-subtle bg-base/85 p-1 shadow-sm">
              <IconButton variant="primary" size="lg" disabled={saving} label="保存备份配置" onClick={handleSave}>
                {saving ? <Spinner size={15} /> : <IconSave width={16.5} height={16.5} />}
              </IconButton>
              {isTargetOn && (
                <>
                  <IconButton size="lg" disabled={testing} label="测试存储连通性" onClick={handleTest}>
                    {testing ? <Spinner size={15} /> : <IconGlobe width={16.5} height={16.5} />}
                  </IconButton>
                  <IconButton size="lg" disabled={running} label="立即执行热备份" onClick={handleRunNow}>
                    {running ? <Spinner size={15} /> : <IconCloudUpload width={17} height={17} className="text-accent" />}
                  </IconButton>
                </>
              )}
            </div>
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
          title="云端快照"
          action={
            <IconButton
              size="sm"
              disabled={loadingSnaps}
              label="刷新云端快照列表"
              onClick={() => void loadSnapshotsAndRuns(cfg.target)}
            >
              <IconRefresh width={14} height={14} className={cn(loadingSnaps && 'animate-spin')} />
            </IconButton>
          }
        >
          {loadingSnaps ? (
            <Loading className="py-8" />
          ) : snapshots.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-ink-4">暂无快照</div>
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
                      <Badge tone="accent">
                        <IconLock width={10} height={10} /> AES-256
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-2.5 text-[11.5px] text-ink-4">
                    <span className="font-mono">{snap.id}</span>
                    <span>· {formatSize(snap.db_bytes)}</span>
                    <span>· {snap.blobs_total} 附件</span>
                  </div>
                </div>
                <IconButton
                  size="sm"
                  variant="secondary"
                  label={`从快照 ${snap.id} 恢复`}
                  onClick={() => openRestoreModal(snap)}
                >
                  <IconRestore width={14.5} height={14.5} />
                </IconButton>
              </div>
            ))
          )}
        </Panel>
      )}

      {/* 4. Recent Backup Execution History */}
      <Panel title="运行记录">
        {runs.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">暂无记录</div>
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
                    {run.kind === 'scheduled' || run.kind === 'auto' ? '自动' : '手动'}
                  </span>
                  {run.target && <span className="rounded-md bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink-3">{run.target.toUpperCase()}</span>}
                  {ok && (
                    <span className="text-[12px] text-ink-3">
                      {formatSize(parsed.dbBytes || run.size_bytes)}
                      {parsed.blobsUploaded !== undefined ? ` · +${parsed.blobsUploaded} 附件` : ''}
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
        `快照恢复成功${typeof res.restored_blobs === 'number' ? `（附件 ${res.restored_blobs} 份）` : ''}`,
      )
      onRestored()
    } catch (err: any) {
      toast(err?.message || '快照恢复失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="恢复云端快照" onClose={onClose}>
      <form onSubmit={submit}>
        <ModalBody className="flex flex-col gap-3.5">
          <div className="rounded-xl border border-[color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] p-3 text-[12.5px] leading-relaxed text-ink">
            回滚至 <strong>{new Date(snapshot.created_at).toLocaleString('zh-CN')}</strong>（<code>{snapshot.id}</code>），此后新增修改将被覆盖。
          </div>

          {snapshot.encrypted && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">解密密码（留空使用当前已存密码）</label>
              <Input
                type="password"
                value={pwd}
                placeholder="AES-256 加密密码…"
                onChange={(e) => setPwd(e.target.value)}
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">
              输入 <code className="font-mono font-bold text-danger">RESTORE</code> 确认：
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
          <IconButton label="取消" size="md" onClick={onClose}>
            <IconClose width={15} height={15} />
          </IconButton>
          <Button
            type="submit"
            variant="danger"
            loading={busy}
            icon={<IconRestore width={14} height={14} />}
            disabled={confirmWord.trim().toUpperCase() !== 'RESTORE'}
          >
            恢复
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}
