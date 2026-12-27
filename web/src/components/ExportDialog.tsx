import { toast } from './dialog'

/**
 * Exports a document or knowledge base as a Markdown `.zip` bundle (with `assets/`).
 */
export async function exportMarkdown(kind: 'doc' | 'repo', id: string) {
  toast('正在打包导出 Markdown…', 1800)
  location.href = `/api/${kind}s/${id}/export`
}
