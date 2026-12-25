// Native Cairn /api/clip/* client using Authorization: Bearer <token>.
import { t } from "./i18n";
import { clipperAuthorization } from "../../../../../src/clipperAuth";
export { clipperAuthorization } from "../../../../../src/clipperAuth";

export type ExtensionSettings = {
  instanceUrl: string;
  password: string;
  notebookId: string;
};

export type ClipTarget = {
  id: string;
  repo_id?: string;
  parent_id?: string | null;
  name: string;
  is_default?: boolean;
};

export type Notebook = ClipTarget;

export type ClipAttachment = {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
};

export type ClipDoc = {
  id: string;
  repo_id: string;
  parent_id: string | null;
  title: string;
  markdown: string;
  tags: string[];
  source_url: string;
  rev: number;
  updated_at: number;
  url: string;
};

export type CreateClipDocInput = {
  target_id: string;
  title: string;
  markdown: string;
  tags: string[];
  source_url: string;
};

export type UpdateClipDocInput = {
  title?: string;
  markdown?: string;
  tags?: string[];
  base_updated_at?: number;
  base_rev?: number;
};

export const DEFAULT_SETTINGS: ExtensionSettings = { instanceUrl: "", password: "", notebookId: "" };

export const clipNotebookId = (
  savedId: string,
  notebooks: ReadonlyArray<{ id: string; parent_id?: string | null; is_default?: boolean }>,
) => {
  const saved = savedId.trim();
  if (saved && notebooks.some((notebook) => notebook.id.trim() && notebook.id === saved)) return saved;
  const explicitDefault = notebooks.find((notebook) => notebook.id.trim() && notebook.is_default);
  if (explicitDefault) return explicitDefault.id;
  const firstRepo = notebooks.find((notebook) => notebook.id.trim() && (notebook.parent_id === null || notebook.parent_id === undefined));
  if (firstRepo) return firstRepo.id;
  return notebooks.find((notebook) => notebook.id.trim())?.id ?? "";
};

export const getSettings = async (): Promise<ExtensionSettings> => {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    instanceUrl: typeof stored.instanceUrl === "string" ? stored.instanceUrl : "",
    password: typeof stored.password === "string" ? stored.password : "",
    notebookId: typeof stored.notebookId === "string" ? stored.notebookId : "",
  };
};

export const saveSettings = async (settings: ExtensionSettings) => {
  await chrome.storage.local.set({ instanceUrl: settings.instanceUrl, password: settings.password, notebookId: settings.notebookId });
};

export const normalizeInstanceUrl = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProtocol.replace(/\/+$/, "");
};

export const getInstancePermissionPattern = (instanceUrl: string) => {
  const url = new URL(normalizeInstanceUrl(instanceUrl));
  return `${url.protocol}//${url.hostname}/*`;
};

export const requestInstancePermission = async (instanceUrl: string) => {
  const granted = await chrome.permissions.request({ origins: [getInstancePermissionPattern(instanceUrl)] });
  if (!granted) throw new Error(t("instancePermissionRequired"));
};

export class ClipApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ClipApiError";
    this.status = status;
  }
}

const extractApiErrorMessage = (body: unknown): string => {
  if (!body || typeof body !== "object") return "";
  const record = body as { message?: unknown; error?: unknown };
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  if (typeof record.error === "string" && record.error.trim()) return record.error.trim();
  if (record.error && typeof record.error === "object") {
    const nested = (record.error as { message?: unknown }).message;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return "";
};

export const clipRequest = async <T>(settings: ExtensionSettings, path: string, init?: RequestInit): Promise<T> => {
  const instanceUrl = normalizeInstanceUrl(settings.instanceUrl);
  if (!instanceUrl || !settings.password) throw new Error(t("missingSettingsDetails"));
  const hasBody = init?.body !== undefined && init?.body !== null;
  const response = await fetch(`${instanceUrl}${path}`, {
    ...init,
    credentials: "omit",
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers as Record<string, string> | undefined),
      Authorization: clipperAuthorization(settings.password),
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ClipApiError(response.status, extractApiErrorMessage(body) || t("requestFailed", String(response.status)));
  }
  return response.json() as Promise<T>;
};

export const clipFormRequest = async <T>(settings: ExtensionSettings, path: string, form: FormData, signal?: AbortSignal): Promise<T> => {
  const instanceUrl = normalizeInstanceUrl(settings.instanceUrl);
  if (!instanceUrl || !settings.password) throw new Error(t("missingSettingsDetails"));
  const response = await fetch(`${instanceUrl}${path}`, {
    method: "POST",
    credentials: "omit",
    headers: { Authorization: clipperAuthorization(settings.password) },
    body: form,
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ClipApiError(response.status, extractApiErrorMessage(body) || t("requestFailed", String(response.status)));
  }
  return response.json() as Promise<T>;
};

export const listClipTargets = (settings: ExtensionSettings) =>
  clipRequest<{ targets: ClipTarget[] }>(settings, "/api/clip/targets");

export const listNotebooks = async (settings: ExtensionSettings): Promise<{ notebooks: Notebook[] }> => {
  const response = await listClipTargets(settings);
  return { notebooks: Array.isArray(response?.targets) ? response.targets : [] };
};

export const uploadClipImage = async (
  settings: ExtensionSettings,
  file: { bytes: Uint8Array; mimeType: string; filename: string },
  signal?: AbortSignal,
) => {
  const buffer = new ArrayBuffer(file.bytes.byteLength);
  new Uint8Array(buffer).set(file.bytes);
  const form = new FormData();
  form.append("file", new File([buffer], file.filename, { type: file.mimeType }));
  return clipFormRequest<{ attachment: ClipAttachment }>(settings, "/api/clip/upload", form, signal);
};

export const createClipDoc = (settings: ExtensionSettings, body: CreateClipDocInput) =>
  clipRequest<{ doc: ClipDoc }>(settings, "/api/clip/docs", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const getClipDoc = (settings: ExtensionSettings, docId: string) =>
  clipRequest<{ doc: ClipDoc }>(settings, `/api/clip/docs/${encodeURIComponent(docId)}`);

export const updateClipDoc = (
  settings: ExtensionSettings,
  docId: string,
  body: UpdateClipDocInput,
  signal?: AbortSignal,
) =>
  clipRequest<{ doc: ClipDoc }>(settings, `/api/clip/docs/${encodeURIComponent(docId)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
    signal,
  });

export const deleteClipDoc = (settings: ExtensionSettings, docId: string) =>
  clipRequest<{ ok: boolean }>(settings, `/api/clip/docs/${encodeURIComponent(docId)}`, {
    method: "DELETE",
  });

export const clipDocBrowserUrl = (
  instanceUrl: string,
  doc: { url?: string | null; repo_id?: string | null; id?: string | null },
) => {
  const origin = normalizeInstanceUrl(instanceUrl);
  if (!origin) return "";
  const path = doc.url && doc.url.trim()
    ? (doc.url.startsWith("/") ? doc.url : `/${doc.url}`)
    : doc.repo_id && doc.id
      ? `/r/${encodeURIComponent(doc.repo_id)}/d/${encodeURIComponent(doc.id)}`
      : "";
  return path ? `${origin}${path}` : "";
};

export const openClippedDoc = async (
  settings: ExtensionSettings,
  doc: { url?: string | null; repo_id?: string | null; id?: string | null },
) => {
  const url = clipDocBrowserUrl(settings.instanceUrl, doc);
  if (!url) return "";
  await chrome.tabs.create({ url });
  return url;
};

export const testConnection = async (settings: ExtensionSettings) => {
  await requestInstancePermission(settings.instanceUrl);
  return (await listNotebooks(settings)).notebooks;
};
