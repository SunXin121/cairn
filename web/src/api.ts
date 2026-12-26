import { emitAppEvent } from './events'
import { broadcastLocalSync, CLIENT_ID } from './sync/realtime'
import type {
  Field,
  FieldOptions,
  FieldType,
  FilterCond,
  FormShowIf,
  HistoryEntry,
  Op,
  Rec,
  SortRule,
  TableData,
  View,
  ViewConfig,
} from './table/types'

export type RepoAccessRole = 'owner' | 'editor' | 'viewer'

export interface Repo {
  id: string
  owner_id?: string
  owner_username?: string
  owner_name?: string
  role?: RepoAccessRole
  member_count?: number
  name: string
  description: string
  icon: string
  home_doc_id?: string | null
  sort: number
  doc_count: number
  created_at: number
  updated_at: number
}

export interface RepoMember {
  user_id: string
  username: string
  display_name: string
  avatar: string
  role: RepoAccessRole
  created_at: number
}

export interface UserBrief {
  id: string
  username: string
  display_name: string
  avatar: string
}

export type NodeType = 'doc' | 'table'

export interface TreeNode {
  id: string
  repo_id: string
  parent_id: string | null
  type: NodeType
  title: string
  icon?: string
  tags?: string[]
  role?: RepoAccessRole
  can_manage_members?: boolean
  can_edit_subtree?: boolean
  direct_collab?: boolean
  member_count?: number
  repo_accessible?: boolean
  sort: number
  created_at: number
  updated_at: number
}

export interface NodeMember {
  user_id: string
  username: string
  display_name: string
  avatar: string
  role: RepoAccessRole
  include_subtree: boolean
  inherited: boolean
  source: 'owner' | 'repo' | 'ancestor' | 'direct'
  source_title?: string
  direct_role?: 'editor' | 'viewer'
  created_at: number
}

export interface SharedNodeItem {
  id: string
  repo_id: string
  repo_name?: string
  repo_accessible: boolean
  type: NodeType
  title: string
  icon?: string
  tags?: string[]
  role: RepoAccessRole
  include_subtree: boolean
  owner_username: string
  owner_name: string
  owner_avatar?: string
  shared_at: number
  updated_at: number
}

export interface Doc extends TreeNode {
  markdown: string
  properties?: Record<string, any>
  content_updated_at: number
}

export interface TagCount {
  tag: string
  count: number
}

export interface Version {
  id: number
  node_id: string
  title: string
  markdown?: string
  size: number
  created_at: number
}

export interface RecentDoc {
  id: string
  repo_id: string
  repo_name: string
  path?: string
  title: string
  icon?: string
  tags?: string[]
  type: NodeType
  clipped?: boolean
  updated_at: number
}

export interface TableSummary {
  id: string
  title: string
  repo_id: string
  repo_name: string
  views: { id: string; name: string; type: string }[]
}

export interface SearchHit extends RecentDoc {
  snippet: string
  table_id?: string
  record_id?: string
  record_title?: string
}

export interface TrashItem {
  kind: 'repo' | 'node'
  id: string
  type: string
  title: string
  repo_id: string
  repo_name: string
  path?: string
  deleted_at: number
}

export interface Attachment {
  id: string
  name: string
  mime: string
  size: number
  url: string
}

export interface Share {
  token: string
  slug?: string
  target_type: 'node' | 'repo'
  target_id: string
  view_id: string | null
  node_type: string
  has_password: boolean
  password?: string
  allow_indexing: boolean
  expires_at: number | null
  enabled: boolean
  view_count: number
  created_at: number
  updated_at: number
  title: string
  repo_id: string
  repo_name: string
  target_alive: boolean
}

export interface ShareInfo {
  token: string
  type: 'node' | 'repo'
  title: string
  expires_at: number | null
  allow_indexing?: boolean
  doc_id?: string
  home_doc_id?: string | null
  node_type?: string
  has_children?: boolean
  share_subtree?: boolean
  repo?: { name: string; description: string; home_doc_id?: string | null; updated_at: number }
}

export interface PublicSearchHit {
  id: string
  title: string
  icon?: string
  tags?: string[]
  type: NodeType | 'record_doc'
  path?: string
  snippet: string
  updated_at: number
  table_id?: string
  record_id?: string
  record_title?: string
}

export type MCPScope = 'mcp:read' | 'mcp:write' | 'mcp:trash' | 'clipper:write'

export interface MCPGrant {
  id: string
  kind: 'api_key' | 'oauth'
  name: string
  client_id?: string
  prefix: string
  scopes: MCPScope[]
  created_at: number
  last_used_at: number | null
  expires_at: number | null
}

export interface OAuthAuthorizeInfo {
  client_id: string
  client_name: string
  redirect_uri: string
  requested_scopes: MCPScope[]
}

export interface PublicNode {
  id: string
  parent_id: string | null
  type: NodeType
  title: string
  icon?: string
  tags?: string[]
  sort: number
  updated_at: number
}

export interface PublicDoc {
  id: string
  title: string
  icon?: string
  tags?: string[]
  markdown: string
  updated_at: number
}

export interface StorageStats {
  attachments: number
  blobs: number
  logical_bytes: number
  stored_bytes: number
  unreferenced: number
  unreferenced_bytes: number
  docs: number
  versions: number
  db_bytes: number
  grace_hours: number
}

/** A document or table found by title (for links between documents). */
export interface NodeRef {
  id: string
  repo_id: string
  repo_name: string
  type: 'doc' | 'table' | 'record_doc'
  title: string
  table_id?: string
  record_id?: string
  updated_at: number
}

/** Detail of the `qj-node-renamed` window event. */
export interface NodeRenamed {
  id: string
  type: NodeType
  from: string
  to: string
}

/** A document linking to a node, with the text around the link. */
export interface Backlink {
  id: string
  repo_id: string
  repo_name: string
  type?: string
  table_id?: string
  record_id?: string
  title: string
  updated_at: number
  snippet: string
}

export interface ClientConfig {
  version: string
  drawio_url: string
  excalidraw_url?: string
  max_upload_mb: number
  trash_days: number
  public_site_index?: boolean
  allow_register?: boolean
}

export interface UserInfo {
  id: string
  username: string
  display_name: string
  avatar: string
  role: 'admin' | 'user'
  disabled?: boolean
  repo_count?: number
  created_at: number
  last_login_at?: number | null
}

export interface AuthStatus {
  authenticated?: boolean
  admin: boolean
  allow_register?: boolean
  has_passkey?: boolean
  totp_enabled?: boolean
  password_from_env?: boolean
  user?: UserInfo | null
}

export interface SessionInfo {
  id: string
  ip: string
  user_agent: string
  created_at: number
  last_seen: number
  current: boolean
}

export interface PasskeyInfo {
  id: string
  name: string
  created_at: number
  last_used_at: number | null
}

export interface AuditLogEntry {
  id: number
  actor: string
  action: string
  target: string
  ip: string
  detail?: any
  created_at: number
}

export type BackupTargetKind = '' | 'off' | 's3' | 'webdav' | 'local'
export type BackupSchedule = '' | 'manual' | '6h' | 'daily' | 'weekly'

export interface BackupConfig {
  enabled?: boolean
  target: BackupTargetKind
  prefix?: string
  schedule?: BackupSchedule
  retain_count?: number
  s3_endpoint?: string
  s3_region?: string
  s3_bucket?: string
  s3_access_key?: string
  s3_secret_key?: string
  has_s3_secret?: boolean
  s3_force_path_style?: boolean
  webdav_url?: string
  webdav_username?: string
  webdav_password?: string
  has_webdav_password?: boolean
  local_dir?: string
  encryption_enabled?: boolean
  encryption_password?: string
  has_encryption_password?: boolean
}

export interface BackupRun {
  id: number
  kind: string
  target: string
  status: string
  size_bytes: number
  db_bytes?: number
  blobs_uploaded?: number
  blobs_total?: number
  detail?: any
  error?: string
  started_at: number
  finished_at?: number | null
}

export interface BackupSnapshot {
  id: string
  created_at: number
  db_bytes: number
  blobs_total: number
  encrypted: boolean
  version?: string
}

export interface FormPublishInfo {
  exists: boolean
  token?: string
  enabled: boolean
  has_password?: boolean
  password?: string
  expires_at?: number | null
  max_submissions?: number | null
  submit_count: number
  rate_limit_min: number
  url?: string
}

export interface PublicFormField {
  id: string
  name: string
  type: FieldType
  options: FieldOptions
  required?: boolean
  label?: string
  placeholder?: string
  help?: string
  default_value?: any
  show_if?: FormShowIf | FilterCond | null
}

export interface PublicFormSchema {
  accepting: boolean
  closed_reason?: string
  title: string
  description?: string
  cover_color?: string
  submit_text?: string
  thank_you_text?: string
  allow_resubmit?: boolean
  fields?: PublicFormField[]
}

export interface FormUploadedAttachment extends Attachment {
  ticket: string
}

export type TemplateKind = 'doc' | 'table' | 'record_doc'

export interface TemplateSummary {
  id: string
  repo_id?: string | null
  kind: TemplateKind
  title: string
  description: string
  icon: string
  builtin: boolean
  updated_at: number
}

export interface TemplatePayload {
  markdown?: string
  icon?: string
  tags?: string[]
  properties?: Record<string, any>
  fields?: Field[]
  views?: View[]
  sample_records?: Record<string, any>[]
}

export interface TemplateDetail extends TemplateSummary {
  payload?: TemplatePayload
}

export class ApiError extends Error {
  status: number
  data: any
  constructor(status: number, message: string, data: any) {
    super(message)
    this.status = status
    this.data = data
  }
}

/** Fired whenever the server says we are not logged in. */
export const authEvents = new EventTarget()

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && method !== 'HEAD') headers['X-Client-ID'] = CLIENT_ID
  const res = await fetch(url, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  })
  const text = await res.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/') && !url.startsWith('/api/s/') && !url.startsWith('/api/f/'))
      authEvents.dispatchEvent(new Event('unauthorized'))
    const message = typeof data?.error === 'string' ? data.error : data?.error?.message
    throw new ApiError(res.status, message || res.statusText || '请求失败', data)
  }
  return data as T
}

export const api = {
  me: () => request<AuthStatus>('GET', '/api/auth/me'),
  login: (username: string, password: string, totp_code?: string) =>
    request<{ ok?: boolean; totp_required?: boolean; user?: UserInfo }>('POST', '/api/auth/login', {
      username,
      password,
      ...(totp_code ? { totp_code } : {}),
    }),
  register: (username: string, password: string, display_name?: string) =>
    request<{ ok?: boolean; user?: UserInfo }>('POST', '/api/auth/register', {
      username,
      password,
      ...(display_name ? { display_name } : {}),
    }),
  updateProfile: (patch: { display_name?: string; avatar?: string }) =>
    request<{ ok?: boolean; user?: UserInfo }>('PATCH', '/api/auth/profile', patch),
  logout: () => request('POST', '/api/auth/logout'),
  changePassword: (current_password: string, new_password: string) =>
    request<{ ok?: boolean }>('POST', '/api/auth/password', { current_password, new_password }),
  sessions: () =>
    request<{ sessions: SessionInfo[] } | SessionInfo[]>('GET', '/api/auth/sessions').then((r) =>
      Array.isArray(r) ? r : (r?.sessions ?? []),
    ),
  revokeSession: (id: string) => request('DELETE', `/api/auth/sessions/${encodeURIComponent(id)}`),
  revokeOtherSessions: () => request('POST', '/api/auth/sessions/revoke-others'),

  totpSetup: () => request<{ secret: string; otpauth_url: string }>('POST', '/api/auth/totp/setup'),
  totpEnable: (secret: string, code: string) =>
    request<{ recovery_codes: string[] }>('POST', '/api/auth/totp/enable', { secret, code }),
  totpDisable: (body: { password?: string; code?: string }) =>
    request<{ ok?: boolean }>('POST', '/api/auth/totp/disable', body),

  passkeys: () =>
    request<{ passkeys: PasskeyInfo[] } | PasskeyInfo[]>('GET', '/api/auth/passkeys').then((r) =>
      Array.isArray(r) ? r : (r?.passkeys ?? []),
    ),
  passkeyRegisterBegin: () => request<any>('POST', '/api/auth/passkeys/register/begin'),
  passkeyRegisterFinish: (body: {
    name: string
    credential_id: string
    public_key_spki: string
    alg: number
    client_data_json: string
    authenticator_data: string
    transports?: string[]
  }) => request<any>('POST', '/api/auth/passkeys/register/finish', body),
  deletePasskey: (id: string) => request('DELETE', `/api/auth/passkeys/${encodeURIComponent(id)}`),
  passkeyLoginBegin: (username?: string) =>
    request<any>('POST', '/api/auth/passkeys/login/begin', username ? { username } : {}),
  passkeyLoginFinish: (body: {
    credential_id: string
    authenticator_data: string
    client_data_json: string
    signature: string
  }) => request<{ ok: boolean; user?: UserInfo }>('POST', '/api/auth/passkeys/login/finish', body),

  auditLogs: (limit = 100) =>
    request<{ logs: AuditLogEntry[] } | AuditLogEntry[]>('GET', `/api/audit-logs?limit=${limit}`).then((r) =>
      Array.isArray(r) ? r : (r?.logs ?? []),
    ),
  updateSettings: async (patch: { public_site_index?: boolean; allow_register?: boolean }) => {
    const res = await request<any>('PATCH', '/api/settings', patch)
    resetConfig()
    return res
  },

  adminUsers: () =>
    request<{ users: UserInfo[] } | UserInfo[]>('GET', '/api/admin/users').then((r) =>
      Array.isArray(r) ? r : (r?.users ?? []),
    ),
  adminCreateUser: (body: { username: string; display_name?: string; password: string; role?: 'user' | 'admin' }) =>
    request<UserInfo>('POST', '/api/admin/users', body),
  adminUpdateUser: (
    id: string,
    patch: { display_name?: string; role?: 'user' | 'admin'; disabled?: boolean; new_password?: string },
  ) => request<UserInfo>('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, patch),
  adminDeleteUser: (id: string) => request('DELETE', `/api/admin/users/${encodeURIComponent(id)}`),

  backupConfig: () =>
    request<any>('GET', '/api/backup/config').then((r): BackupConfig => {
      const target = (r?.enabled === false ? 'off' : r?.target || 'off') as BackupTargetKind
      return {
        ...r,
        enabled: target !== 'off' && target !== '',
        target,
        schedule: (r?.schedule || '') as BackupSchedule,
        retain_count: typeof r?.retain_count === 'number' && r.retain_count > 0 ? r.retain_count : 14,
      }
    }),
  saveBackupConfig: (cfg: BackupConfig) => {
    const active = cfg.target !== '' && cfg.target !== 'off'
    return request<BackupConfig>('PUT', '/api/backup/config', {
      ...cfg,
      enabled: active,
      target: active ? cfg.target : 'off',
      schedule: cfg.schedule === 'manual' ? '' : (cfg.schedule ?? ''),
    })
  },
  testBackup: (cfg?: BackupConfig) => {
    const body = cfg
      ? {
          ...cfg,
          enabled: cfg.target !== '' && cfg.target !== 'off',
          schedule: cfg.schedule === 'manual' ? '' : (cfg.schedule ?? ''),
        }
      : undefined
    return request<{ ok: boolean; latency_ms?: number }>('POST', '/api/backup/test', body)
  },
  runBackup: () => request<BackupRun>('POST', '/api/backup/run'),
  backupRuns: () =>
    request<{ runs: BackupRun[] } | BackupRun[]>('GET', '/api/backup/runs').then((r) =>
      Array.isArray(r) ? r : (r?.runs ?? []),
    ),
  backupSnapshots: () =>
    request<{ snapshots: BackupSnapshot[] } | BackupSnapshot[]>('GET', '/api/backup/snapshots').then((r) =>
      Array.isArray(r) ? r : (r?.snapshots ?? []),
    ),
  restoreBackup: (body: { snapshot_id: string; encryption_password?: string }) =>
    request<{ ok: boolean; restored_blobs?: number }>('POST', '/api/backup/restore', body),


  repos: () => request<Repo[]>('GET', '/api/repos'),
  repo: (id: string) => request<Repo>('GET', `/api/repos/${id}`),
  createRepo: (name: string, description = '', icon = '') => request<Repo>('POST', '/api/repos', { name, description, icon }),
  updateRepo: (id: string, patch: Partial<Pick<Repo, 'name' | 'description' | 'icon' | 'home_doc_id'>>) =>
    request<Repo>('PATCH', `/api/repos/${id}`, patch),
  deleteRepo: (id: string) => request('DELETE', `/api/repos/${id}`),
  tree: (repoId: string) => request<TreeNode[]>('GET', `/api/repos/${repoId}/tree`),
  lookupUsers: (q: string) =>
    request<{ users: UserBrief[] } | UserBrief[]>('GET', `/api/users/lookup?q=${encodeURIComponent(q)}`).then((r) =>
      Array.isArray(r) ? r : (r?.users ?? []),
    ),
  repoMembers: (repoId: string) =>
    request<{ members: RepoMember[] } | RepoMember[]>('GET', `/api/repos/${encodeURIComponent(repoId)}/members`).then(
      (r) => (Array.isArray(r) ? r : (r?.members ?? [])),
    ),
  addRepoMember: (repoId: string, body: { username: string; role: 'editor' | 'viewer' }) =>
    request<{ ok: boolean; members?: RepoMember[] }>('POST', `/api/repos/${encodeURIComponent(repoId)}/members`, body),
  updateRepoMember: (repoId: string, userId: string, role: 'editor' | 'viewer') =>
    request('PATCH', `/api/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(userId)}`, { role }),
  removeRepoMember: (repoId: string, userId: string) =>
    request('DELETE', `/api/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(userId)}`),

  nodeMembers: (nodeId: string) =>
    request<{ can_manage?: boolean; members?: NodeMember[] } | NodeMember[]>(
      'GET',
      `/api/nodes/${encodeURIComponent(nodeId)}/members`,
    ).then((r) =>
      Array.isArray(r)
        ? { can_manage: false, members: r }
        : { can_manage: Boolean(r?.can_manage), members: r?.members ?? [] },
    ),
  addNodeMember: (
    nodeId: string,
    body: { username: string; role: 'editor' | 'viewer'; include_subtree?: boolean },
  ) =>
    request<{ ok: boolean; can_manage?: boolean; members?: NodeMember[] }>(
      'POST',
      `/api/nodes/${encodeURIComponent(nodeId)}/members`,
      body,
    ),
  updateNodeMember: (
    nodeId: string,
    userId: string,
    patch: { role?: 'editor' | 'viewer'; include_subtree?: boolean },
  ) =>
    request(
      'PATCH',
      `/api/nodes/${encodeURIComponent(nodeId)}/members/${encodeURIComponent(userId)}`,
      patch,
    ),
  removeNodeMember: (nodeId: string, userId: string) =>
    request('DELETE', `/api/nodes/${encodeURIComponent(nodeId)}/members/${encodeURIComponent(userId)}`),
  sharedWithMe: () =>
    request<{ items: SharedNodeItem[] } | SharedNodeItem[]>('GET', '/api/shared-with-me').then((r) =>
      Array.isArray(r) ? r : (r?.items ?? []),
    ),

  createNode: async (repo_id: string, parent_id: string | null, type: NodeType, title = '', markdown?: string) => {
    const n = await request<TreeNode>('POST', '/api/nodes', { repo_id, parent_id, type, title, markdown })
    broadcastLocalSync({ type: 'tree.changed', repo_id })
    return n
  },
  /** Renames a node; with `prev`, editors showing links to it follow (see Editor.tsx). */
  renameNode: async (id: string, title: string, prev?: { type: NodeType; title: string }) => {
    const n = await request<TreeNode>('PATCH', `/api/nodes/${id}`, { title })
    if (prev && prev.title !== n.title)
      emitAppEvent('qj-node-renamed', { id, type: prev.type, from: prev.title, to: n.title })
    broadcastLocalSync({ type: 'tree.changed', repo_id: n.repo_id })
    return n
  },
  updateNodeConfig: async (id: string, patch: { title?: string; icon?: string; default_template_id?: string | null }) => {
    const body: Record<string, any> = {}
    if (patch.title !== undefined) body.title = patch.title
    if (patch.icon !== undefined) body.icon = patch.icon
    if (patch.default_template_id !== undefined) body.default_template_id = patch.default_template_id ?? ''
    const n = await request<TreeNode & { default_template_id?: string }>('PATCH', `/api/nodes/${encodeURIComponent(id)}`, body)
    if (n?.repo_id) broadcastLocalSync({ type: 'tree.changed', repo_id: n.repo_id })
    return n
  },
  moveNode: async (id: string, parent_id: string | null, sort?: number, repo_id?: string) => {
    const res = await request('POST', `/api/nodes/${id}/move`, {
      parent_id,
      ...(sort !== undefined ? { sort } : {}),
      ...(repo_id ? { repo_id } : {}),
    })
    if (repo_id) broadcastLocalSync({ type: 'tree.changed', repo_id })
    return res
  },
  duplicateNode: async (id: string) => {
    const n = await request<TreeNode>('POST', `/api/nodes/${id}/duplicate`)
    broadcastLocalSync({ type: 'tree.changed', repo_id: n.repo_id })
    return n
  },
  deleteNode: (id: string) => request('DELETE', `/api/nodes/${id}`),
  findNodes: (q: string) => request<NodeRef[]>('GET', `/api/nodes/find?q=${encodeURIComponent(q)}`),
  backlinks: (id: string) => request<Backlink[]>('GET', `/api/nodes/${id}/backlinks`),
  pins: () => request<RecentDoc[]>('GET', '/api/pins'),
  addPin: (id: string) => request('PUT', `/api/pins/${id}`),
  removePin: (id: string) => request('DELETE', `/api/pins/${id}`),

  doc: (id: string) => request<Doc>('GET', `/api/docs/${id}`),
  saveDoc: (
    id: string,
    body: {
      markdown?: string
      delta?: string
      delta_base_len?: number
      delta_target_len?: number
      title?: string
      icon?: string
      tags?: string[]
      properties?: Record<string, any>
      base_updated_at?: number
      force?: boolean
      snapshot?: boolean
    },
  ) =>
    request<{ updated_at: number; title: string; rev?: number; icon?: string; tags?: string[] }>('PUT', `/api/docs/${id}`, body).then((r) => {
      broadcastLocalSync({ type: 'doc.updated', doc_id: id, title: r.title, updated_at: r.updated_at, rev: r.rev })
      return r
    }),
  tags: (repoId?: string) =>
    request<{ tags: TagCount[] } | TagCount[]>('GET', `/api/tags${repoId ? `?repo_id=${encodeURIComponent(repoId)}` : ''}`).then((r) =>
      Array.isArray(r) ? r : (r?.tags ?? []),
    ),
  versions: (id: string) => request<Version[]>('GET', `/api/docs/${id}/versions`),
  version: (vid: number) => request<Version>('GET', `/api/versions/${vid}`),
  restoreVersion: (vid: number) => request<{ updated_at: number }>('POST', `/api/versions/${vid}/restore`),

  tables: () => request<TableSummary[]>('GET', '/api/tables'),
  table: (id: string, opts?: { records?: number; limit?: number; offset?: number }) => {
    const sp = new URLSearchParams()
    if (opts?.records !== undefined) sp.set('records', String(opts.records))
    if (opts?.limit !== undefined) sp.set('limit', String(opts.limit))
    if (opts?.offset !== undefined) sp.set('offset', String(opts.offset))
    const qs = sp.toString()
    return request<TableData>('GET', `/api/tables/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`)
  },
  tableOps: (id: string, payload: Op[] | { batch_id?: string; base_rev?: number; ops: Op[] }) => {
    const body = Array.isArray(payload) ? { ops: payload } : payload
    return request<{ ok?: boolean; rev?: number; dedup?: boolean; updated_at?: number }>('POST', `/api/tables/${id}/ops`, body).then((res) => {
      broadcastLocalSync({
        type: 'table.ops',
        table_id: id,
        rev: res.rev,
        batch_id: body.batch_id,
        ops: body.ops,
      })
      return res
    })
  },
  queryTable: (
    id: string,
    query: { view_id?: string; where_expr?: string; filter?: ViewConfig['filter']; sorts?: SortRule[]; offset?: number; limit?: number },
  ) =>
    request<{ total: number; records: Rec[]; computed?: Record<string, Record<string, any>> }>(
      'POST',
      `/api/tables/${encodeURIComponent(id)}/query`,
      query,
    ),
  initRecordDoc: (tableId: string, recordId: string, markdown?: string) =>
    request<Doc>(
      'POST',
      `/api/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/doc`,
      markdown !== undefined ? { markdown } : {},
    ).then((doc) => {
      broadcastLocalSync({
        type: 'table.ops',
        table_id: tableId,
        record_doc: { record_id: recordId, doc_id: doc.id },
      })
      return doc
    }),
  recordHistory: (id: string, rec: string, before?: number) =>
    request<{ entries: HistoryEntry[]; more: boolean }>('GET', `/api/tables/${id}/records/${rec}/history${before ? `?before=${before}` : ''}`),

  formInfo: (tableId: string, viewId: string) =>
    request<FormPublishInfo>('GET', `/api/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/form`),
  updateForm: (
    tableId: string,
    viewId: string,
    body: {
      enabled: boolean
      password?: string
      clear_password?: boolean
      expires_at?: number | null
      max_submissions?: number | null
      rate_limit_min?: number
    },
  ) => request<FormPublishInfo>('PUT', `/api/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/form`, body),
  regenerateForm: (tableId: string, viewId: string) =>
    request<FormPublishInfo>('POST', `/api/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}/form/regenerate`),

  templates: (opts?: { kind?: TemplateKind; repo_id?: string }) => {
    const sp = new URLSearchParams()
    if (opts?.kind) sp.set('kind', opts.kind)
    if (opts?.repo_id) sp.set('repo_id', opts.repo_id)
    const qs = sp.toString()
    return request<any>('GET', `/api/templates${qs ? `?${qs}` : ''}`).then((r) => {
      const raw: any[] = Array.isArray(r) ? r : (r?.templates ?? [])
      return raw.map(normalizeTemplateSummary)
    })
  },
  template: (id: string) =>
    request<any>('GET', `/api/templates/${encodeURIComponent(id)}`).then(normalizeTemplateDetail),
  createTemplate: (body: {
    from_node_id?: string
    kind?: TemplateKind
    repo_id?: string | null
    title: string
    description?: string
    icon?: string
    payload?: TemplatePayload
  }) => request<any>('POST', '/api/templates', body).then(normalizeTemplateDetail),
  updateTemplate: (
    id: string,
    patch: { title?: string; description?: string; icon?: string; payload?: TemplatePayload },
  ) => request<any>('PATCH', `/api/templates/${encodeURIComponent(id)}`, patch).then(normalizeTemplateDetail),
  deleteTemplate: (id: string) => request('DELETE', `/api/templates/${encodeURIComponent(id)}`),
  applyTemplate: async (
    id: string,
    body: { repo_id?: string; parent_id?: string | null; target_doc_id?: string; title?: string },
  ) => {
    const res = await request<{ node: TreeNode; doc?: Doc }>('POST', `/api/templates/${encodeURIComponent(id)}/apply`, body)
    if (body.target_doc_id && res.doc) {
      broadcastLocalSync({
        type: 'doc.updated',
        doc_id: body.target_doc_id,
        title: res.doc.title,
        updated_at: res.doc.content_updated_at || res.doc.updated_at,
      })
    } else if (res.node?.repo_id) {
      broadcastLocalSync({ type: 'tree.changed', repo_id: res.node.repo_id })
    }
    return res
  },

  recent: () => request<RecentDoc[]>('GET', '/api/recent'),
  search: (q: string, opts?: { repo_id?: string; type?: 'doc' | 'table'; tag?: string }) => {
    const sp = new URLSearchParams()
    sp.set('q', q)
    if (opts?.repo_id) sp.set('repo_id', opts.repo_id)
    if (opts?.type) sp.set('type', opts.type)
    if (opts?.tag) sp.set('tag', opts.tag)
    return request<SearchHit[] | { hits: SearchHit[] }>('GET', `/api/search?${sp.toString()}`).then((r) =>
      Array.isArray(r) ? r : (r?.hits ?? []),
    )
  },

  trash: () => request<TrashItem[]>('GET', '/api/trash'),
  restoreTrash: (kind: string, id: string) => request('POST', `/api/trash/${kind}/${id}/restore`),
  purgeTrash: (kind: string, id: string) => request('DELETE', `/api/trash/${kind}/${id}`),
  emptyTrash: () => request<{ purged: number }>('DELETE', '/api/trash'),

  shares: (target?: { target_type: string; target_id: string }) =>
    request<Share[]>('GET', '/api/shares' + (target ? `?target_type=${target.target_type}&target_id=${target.target_id}` : '')),
  createShare: (body: {
    target_type: 'node' | 'repo'
    target_id: string
    slug?: string
    password?: string
    allow_indexing?: boolean
    expires_at?: number | null
    view_id?: string | null
  }) => request<Share>('POST', '/api/shares', body),
  updateShare: (
    token: string,
    patch: { slug?: string; password?: string; allow_indexing?: boolean; expires_at?: number | null; enabled?: boolean; view_id?: string | null },
  ) => request<Share>('PATCH', `/api/shares/${token}`, patch),
  regenerateShare: (token: string) => request<Share>('POST', `/api/shares/${token}/regenerate`),
  deleteShare: (token: string) => request('DELETE', `/api/shares/${token}`),

  mcpGrants: () => request<MCPGrant[]>('GET', '/api/mcp/grants'),
  createMCPKey: (name: string, scopes: MCPScope[]) => request<{ grant: MCPGrant; token: string }>('POST', '/api/mcp/keys', { name, scopes }),
  revokeMCPGrant: (id: string) => request('DELETE', `/api/mcp/grants/${id}`),
  oauthAuthorizeInfo: (search: string) => request<OAuthAuthorizeInfo>('GET', `/api/mcp/oauth/authorize-info${search}`),
  approveOAuth: (body: {
    approve: boolean
    client_id: string
    redirect_uri: string
    code_challenge: string
    code_challenge_method: string
    state: string
    scopes: MCPScope[]
  }) => request<{ redirect_to: string }>('POST', '/api/mcp/oauth/approve', body),

  storageStats: () => request<StorageStats>('GET', '/api/files/stats'),
  cleanupFiles: () => request<{ removed: number; freed_bytes: number }>('POST', '/api/files/cleanup'),
  config: () => request<ClientConfig>('GET', '/api/config'),
}

/** Visitor-side API for share links (no admin session). */
export const shareApi = {
  info: (token: string) => request<ShareInfo>('GET', `/api/s/${encodeURIComponent(token)}`),
  auth: (token: string, password: string) => request('POST', `/api/s/${encodeURIComponent(token)}/auth`, { password }),
  tree: (token: string) => request<PublicNode[]>('GET', `/api/s/${encodeURIComponent(token)}/tree`),
  doc: (token: string, id: string) => request<PublicDoc>('GET', `/api/s/${encodeURIComponent(token)}/docs/${encodeURIComponent(id)}`),
  table: (token: string, id: string, viewId?: string, opts?: { records?: number }) => {
    const sp = new URLSearchParams()
    if (viewId) sp.set('view', viewId)
    if (opts?.records !== undefined) sp.set('records', String(opts.records))
    const qs = sp.toString()
    return request<TableData>('GET', `/api/s/${encodeURIComponent(token)}/tables/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`)
  },
  search: (token: string, q: string) =>
    request<PublicSearchHit[] | { hits: PublicSearchHit[] }>(
      'GET',
      `/api/s/${encodeURIComponent(token)}/search?q=${encodeURIComponent(q)}`,
    ).then((r) => (Array.isArray(r) ? r : (r?.hits ?? []))),
  markdown: async (token: string, docId?: string) => {
    const url = docId
      ? `/s/${encodeURIComponent(token)}/${encodeURIComponent(docId)}.md`
      : `/s/${encodeURIComponent(token)}.md`
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
      credentials: 'same-origin',
    })
    const text = await res.text()
    if (!res.ok) {
      let message = res.statusText || '请求失败'
      try {
        const data = text ? JSON.parse(text) : null
        if (typeof data?.error === 'string') message = data.error
        else if (typeof data?.error?.message === 'string') message = data.error.message
      } catch {
        if (text.trim()) message = text.trim()
      }
      throw new ApiError(res.status, message, text)
    }
    return text
  },
}

/** Path of a node's page in the admin UI (including `record_doc` -> table `?record=<id>`). */
export const nodePath = (n: {
  id: string
  repo_id: string
  type?: string
  table_id?: string
  record_id?: string
}) => {
  if (n.table_id && n.record_id) {
    return `/r/${n.repo_id}/t/${n.table_id}?record=${encodeURIComponent(n.record_id)}`
  }
  if (n.type === 'table' && n.record_id) {
    return `/r/${n.repo_id}/t/${n.id}?record=${encodeURIComponent(n.record_id)}`
  }
  return `/r/${n.repo_id}/${n.type === 'table' ? 't' : 'd'}/${n.id}`
}

let configP: Promise<ClientConfig> | null = null
export function getConfig() {
  configP ??= api.config().catch((e) => {
    configP = null
    throw e
  })
  return configP
}

/** Drops the cached client config (after changing a setting it reports). */
export function resetConfig() {
  configP = null
}

export const shareURL = (tokenOrSlug: string) => `${typeof location !== 'undefined' ? location.origin : ''}/s/${tokenOrSlug}`
export const formURL = (token: string) => `${typeof location !== 'undefined' ? location.origin : ''}/f/${token}`

function normalizeTemplateSummary(raw: any): TemplateSummary {
  return {
    id: String(raw?.id ?? ''),
    repo_id: raw?.repo_id ?? null,
    kind: (raw?.kind === 'table' || raw?.kind === 'record_doc' ? raw.kind : 'doc') as TemplateKind,
    title: String(raw?.title ?? raw?.name ?? '未命名模板'),
    description: String(raw?.description ?? ''),
    icon: String(raw?.icon ?? ''),
    builtin: Boolean(raw?.builtin),
    updated_at: Number(raw?.updated_at ?? 0),
  }
}

function normalizeTemplateDetail(raw: any): TemplateDetail {
  const base = normalizeTemplateSummary(raw)
  const rawPayload: unknown = raw?.payload
  let payload: TemplatePayload | undefined
  if (typeof rawPayload === 'string') {
    try {
      payload = JSON.parse(rawPayload)
    } catch {
      payload = { markdown: rawPayload }
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    payload = rawPayload as TemplatePayload
  }
  if (!payload && typeof raw?.content === 'string') {
    try {
      const parsed = JSON.parse(raw.content)
      payload = parsed && typeof parsed === 'object' ? parsed : { markdown: raw.content }
    } catch {
      payload = { markdown: raw.content }
    }
  }
  return { ...base, payload }
}

/** Public write-only visitor API for `/f/:token` collection forms (never returns existing records). */
export const formApi = {
  get: (token: string) => request<PublicFormSchema>('GET', `/api/f/${encodeURIComponent(token)}`),
  auth: (token: string, password: string) =>
    request<{ ok: boolean }>('POST', `/api/f/${encodeURIComponent(token)}/auth`, { password }),
  submit: (
    token: string,
    body: { data: Record<string, any>; _hp?: string; tickets?: Record<string, string> },
  ) => request<{ ok: boolean }>('POST', `/api/f/${encodeURIComponent(token)}/submit`, body),
  upload: (token: string, file: Blob, name?: string, onProgress?: (ratio: number) => void): Promise<FormUploadedAttachment> =>
    new Promise((resolve, reject) => {
      const fd = new FormData()
      fd.append('file', file, name ?? (file instanceof File ? file.name : 'file'))
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `/api/f/${encodeURIComponent(token)}/upload`)
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
      xhr.onload = () => {
        let data: any = null
        try {
          data = JSON.parse(xhr.responseText)
        } catch {
          /* ignore */
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          const att = data?.attachment ?? data
          resolve(att as FormUploadedAttachment)
        } else {
          reject(new ApiError(xhr.status, data?.error || '上传失败', data))
        }
      }
      xhr.onerror = () => reject(new ApiError(0, '网络错误，上传失败', null))
      xhr.send(fd)
    }),
}

export function shareCopyText(sh: Pick<Share, 'token' | 'slug' | 'password'>) {
  const url = shareURL(sh.slug || sh.token)
  return sh.password ? `${url}\n访问密码：${sh.password}` : url
}

export function uploadFile(file: Blob, name?: string, onProgress?: (ratio: number) => void): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const fd = new FormData()
    fd.append('file', file, name ?? (file instanceof File ? file.name : 'file'))
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/files')
    xhr.setRequestHeader('X-Client-ID', CLIENT_ID)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
    xhr.onload = () => {
      let data: any = null
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data)
      else reject(new ApiError(xhr.status, data?.error || '上传失败', data))
    }
    xhr.onerror = () => reject(new ApiError(0, '网络错误，上传失败', null))
    xhr.send(fd)
  })
}

export function formatTime(ms: number): string {
  const d = new Date(ms)
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  const today = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.toDateString() === today.toDateString()) return `今天 ${hm}`
  const y = new Date(today)
  y.setDate(today.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === today.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md}`
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
