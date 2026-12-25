import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clipperAuthorization } from '../src/clipperAuth.ts'
import {
  ClipApiError,
  clipDocBrowserUrl,
  createClipDoc,
  deleteClipDoc,
  getClipDoc,
  getSettings,
  listClipTargets,
  listNotebooks,
  openClippedDoc,
  saveSettings,
  updateClipDoc,
  uploadClipImage,
} from '../vendor/edgeever/apps/extension/src/extension.ts'

test('clipperAuthorization sends Bearer for Clipper Keys (qj_...) and ASCII admin passwords', () => {
  assert.equal(clipperAuthorization('qj_0123456789abcdef'), 'Bearer qj_0123456789abcdef')
  assert.equal(clipperAuthorization('admin-secret:123!'), 'Bearer admin-secret:123!')
  assert.equal(clipperAuthorization('correct horse battery'), 'Bearer correct horse battery')
})

test('clipperAuthorization falls back cleanly for UTF-8 or whitespace-padded admin passwords', () => {
  const paddedUtf8 = ' 管理:剪藏密码 '
  assert.equal(
    clipperAuthorization(paddedUtf8),
    `Basic ${Buffer.from(`admin:${paddedUtf8}`, 'utf8').toString('base64')}`,
  )
})

test('settings persist only address, credential and destination', async () => {
  const settings = { instanceUrl: 'https://notes.example', password: 'qj_clip_token', notebookId: 'repo_1:doc_2' }
  const previous = globalThis.chrome
  let saved
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...settings }),
        set: async (value) => { saved = value },
      },
    },
  }
  try {
    assert.deepEqual(await getSettings(), settings)
    await saveSettings(settings)
    assert.deepEqual(saved, settings)
    assert.deepEqual(Object.keys(saved).sort(), ['instanceUrl', 'notebookId', 'password'])
  } finally {
    globalThis.chrome = previous
  }
})

test('native /api/clip/* client maps targets, uploads, docs CRUD, 409 conflicts and note browser URLs', async () => {
  const settings = { instanceUrl: 'https://notes.example/', password: 'qj_live_token_abc', notebookId: 'repo_1' }
  const previousFetch = globalThis.fetch
  const previousChrome = globalThis.chrome
  const calls = []
  const openedTabs = []

  globalThis.chrome = {
    i18n: { getMessage: (key) => key },
    tabs: {
      create: async (opts) => { openedTabs.push(opts) },
    },
  }

  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers)
    calls.push({ url: String(url), method: init.method ?? 'GET', headers, body: init.body, credentials: init.credentials })
    assert.equal(headers.get('Authorization'), 'Bearer qj_live_token_abc')
    assert.equal(init.credentials, 'omit')

    const parsed = new URL(String(url))
    if (parsed.pathname === '/api/clip/targets' && (init.method ?? 'GET') === 'GET') {
      return Response.json({
        targets: [
          { id: 'repo_1', repo_id: 'repo_1', parent_id: null, name: '知识库', is_default: true },
          { id: 'repo_1:doc_folder', repo_id: 'repo_1', parent_id: 'doc_folder', name: '知识库 / 剪藏归档' },
        ],
      })
    }
    if (parsed.pathname === '/api/clip/upload' && init.method === 'POST') {
      assert.equal(headers.has('Content-Type'), false)
      assert.ok(init.body instanceof FormData)
      const file = init.body.get('file')
      assert.ok(file instanceof File)
      return Response.json({
        attachment: {
          id: 'att_123',
          name: file.name,
          mime: file.type,
          size: file.size,
          url: `/files/att_123/${encodeURIComponent(file.name)}`,
        },
      }, { status: 201 })
    }
    if (parsed.pathname === '/api/clip/docs' && init.method === 'POST') {
      const payload = JSON.parse(init.body)
      return Response.json({
        doc: {
          id: 'doc_99',
          repo_id: 'repo_1',
          parent_id: null,
          title: payload.title,
          markdown: payload.markdown,
          tags: payload.tags,
          source_url: payload.source_url,
          rev: 1,
          updated_at: 1700000001000,
          url: '/r/repo_1/d/doc_99',
        },
      }, { status: 201 })
    }
    if (parsed.pathname === '/api/clip/docs/doc_99' && (init.method ?? 'GET') === 'GET') {
      return Response.json({
        doc: {
          id: 'doc_99',
          repo_id: 'repo_1',
          parent_id: null,
          title: 'Clipped Doc',
          markdown: '![img](/files/att_123/photo.png)',
          tags: ['web-clip'],
          source_url: 'https://example.com/post',
          rev: 2,
          updated_at: 1700000002000,
          url: '/r/repo_1/d/doc_99',
        },
      })
    }
    if (parsed.pathname === '/api/clip/docs/doc_99' && init.method === 'PATCH') {
      const payload = JSON.parse(init.body)
      if (payload.base_rev === 999) {
        return Response.json({ error: 'conflict', message: 'Document modified in Cairn' }, { status: 409 })
      }
      return Response.json({
        doc: {
          id: 'doc_99',
          repo_id: 'repo_1',
          parent_id: null,
          title: 'Clipped Doc',
          markdown: payload.markdown,
          tags: ['web-clip'],
          source_url: 'https://example.com/post',
          rev: 2,
          updated_at: 1700000002000,
          url: '/r/repo_1/d/doc_99',
        },
      })
    }
    if (parsed.pathname === '/api/clip/docs/doc_99' && init.method === 'DELETE') {
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`)
  }

  try {
    const targetsRes = await listClipTargets(settings)
    assert.equal(targetsRes.targets.length, 2)
    const notebooksRes = await listNotebooks(settings)
    assert.deepEqual(notebooksRes.notebooks, targetsRes.targets)

    const uploaded = await uploadClipImage(settings, {
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
      filename: 'photo.png',
    })
    assert.equal(uploaded.attachment.url, '/files/att_123/photo.png')

    const created = await createClipDoc(settings, {
      target_id: 'repo_1',
      title: 'Clipped Doc',
      markdown: '![img](https://example.com/photo.png)',
      tags: ['web-clip'],
      source_url: 'https://example.com/post',
    })
    assert.equal(created.doc.url, '/r/repo_1/d/doc_99')

    const updated = await updateClipDoc(settings, 'doc_99', {
      markdown: `![img](${uploaded.attachment.url})`,
      base_updated_at: created.doc.updated_at,
      base_rev: created.doc.rev,
    })
    assert.equal(updated.doc.rev, 2)

    await assert.rejects(
      () => updateClipDoc(settings, 'doc_99', { markdown: 'stale', base_rev: 999 }),
      (err) => err instanceof ClipApiError && err.status === 409 && err.message === 'Document modified in Cairn',
    )

    const fetched = await getClipDoc(settings, 'doc_99')
    assert.equal(fetched.doc.id, 'doc_99')

    assert.equal(clipDocBrowserUrl(settings.instanceUrl, fetched.doc), 'https://notes.example/r/repo_1/d/doc_99')
    const openedUrl = await openClippedDoc(settings, fetched.doc)
    assert.equal(openedUrl, 'https://notes.example/r/repo_1/d/doc_99')
    assert.deepEqual(openedTabs, [{ url: 'https://notes.example/r/repo_1/d/doc_99' }])

    const deleted = await deleteClipDoc(settings, 'doc_99')
    assert.deepEqual(deleted, { ok: true })
    assert.equal(calls.length, 8)
  } finally {
    globalThis.fetch = previousFetch
    globalThis.chrome = previousChrome
  }
})
