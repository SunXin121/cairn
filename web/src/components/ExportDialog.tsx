/**
 * Exports a document or knowledge base as a Markdown `.zip` bundle (with `assets/`).
 */
export async function exportMarkdown(kind: 'doc' | 'repo', id: string) {
  location.href = `/api/${kind}s/${id}/export`
}
