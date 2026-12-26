import { filenameForImage, markdownDestination, MAX_IMAGE_BYTES, type ImageNoteClient, type StoredImage } from "./image-clip";

// A long article can reference hundreds of images. Keep the extra uploads after
// a clip bounded; the remaining images keep their original addresses.
export const MAX_PAGE_IMAGES = 30;
export const MAX_PAGE_IMAGE_TOTAL_BYTES = 60 * 1024 * 1024;
// The whole copy, from the first download to the rewritten note, finishes
// within this budget so the popup or selection feedback never waits longer.
export const PAGE_IMAGE_BUDGET_MS = 45_000;
// No new download or upload starts after this point; the rest of the budget
// is kept for rewriting the note.
export const PAGE_IMAGE_TRANSFER_BUDGET_MS = 35_000;
export const PAGE_IMAGE_REQUEST_TIMEOUT_MS = 15_000;

export type PageImageRef = {
  /** The image destination as Markdown parses it (escapes resolved). */
  href: string;
  /** The absolute http(s) address used to download the image. */
  url: string;
};

type LocatedImage = {
  href: string;
  title: string | null;
  /** Offset just past the closing `]` of the image label. */
  labelEnd: number;
  end: number;
};

const ASCII_PUNCT = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
};

const unescapeMarkdown = (raw: string): string => {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length && ASCII_PUNCT.test(raw[i + 1])) {
      out += raw[++i];
      continue;
    }
    if (raw[i] === "&") {
      const m = /^&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z0-9]+));/.exec(raw.slice(i));
      if (m) {
        if (m[1] !== undefined) {
          const cp = Number.parseInt(m[1], 10);
          out += cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
          i += m[0].length - 1;
          continue;
        }
        if (m[2] !== undefined) {
          const cp = Number.parseInt(m[2], 16);
          out += cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
          i += m[0].length - 1;
          continue;
        }
        const key = m[3].toLowerCase();
        if (Object.hasOwn(NAMED_ENTITIES, key)) {
          out += NAMED_ENTITIES[key];
          i += m[0].length - 1;
          continue;
        }
      }
    }
    out += raw[i];
  }
  return out;
};

const normalizeRefLabel = (raw: string): string =>
  raw.replace(/\r?\n(?:[ \t]*>[ \t]?)+/g, " ").trim().replace(/[ \t\r\n]+/g, " ").toLowerCase();

const parseDestinationAndTitle = (
  src: string,
  pos: number,
  requireClosingParen: boolean,
): { href: string; title: string | null; end: number } | null => {
  const len = src.length;
  const skipWs = (idx: number) => {
    while (idx < len && (src[idx] === " " || src[idx] === "\t" || src[idx] === "\r" || src[idx] === "\n")) {
      idx++;
      if (src[idx - 1] === "\n") {
        while (idx < len && (src[idx] === " " || src[idx] === "\t" || src[idx] === ">")) idx++;
      }
    }
    return idx;
  };

  let i = skipWs(pos);
  if (i >= len) return null;

  let rawHref = "";
  if (src[i] === "<") {
    i++;
    const start = i;
    while (i < len && src[i] !== ">" && src[i] !== "\n" && src[i] !== "\r") {
      if (src[i] === "\\" && i + 1 < len) i++;
      i++;
    }
    if (i >= len || src[i] !== ">") return null;
    rawHref = src.slice(start, i);
    i++;
  } else {
    const start = i;
    let parens = 0;
    while (i < len) {
      const ch = src[i];
      if (ch === "\\" && i + 1 < len && ASCII_PUNCT.test(src[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") break;
      if (ch === "(") {
        parens++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (parens === 0) break;
        parens--;
        i++;
        continue;
      }
      i++;
    }
    if (parens !== 0) return null;
    rawHref = src.slice(start, i);
    if (!rawHref && !requireClosingParen) return null;
  }

  let title: string | null = null;
  const afterHref = i;
  i = skipWs(i);
  const hadWs = i > afterHref;

  if (hadWs && i < len && (src[i] === '"' || src[i] === "'" || src[i] === "(")) {
    const open = src[i];
    const close = open === "(" ? ")" : open;
    let j = i + 1;
    const tStart = j;
    while (j < len && src[j] !== close) {
      if (src[j] === "\\" && j + 1 < len) j++;
      j++;
    }
    if (j < len && src[j] === close) {
      const afterTitle = skipWs(j + 1);
      if (!requireClosingParen || (afterTitle < len && src[afterTitle] === ")")) {
        title = unescapeMarkdown(src.slice(tStart, j));
        i = afterTitle;
      }
    }
  }

  if (requireClosingParen) {
    if (i >= len || src[i] !== ")") return null;
    return { href: unescapeMarkdown(rawHref), title, end: i + 1 };
  }
  return { href: unescapeMarkdown(rawHref), title, end: i };
};

const skipCodeSpan = (src: string, start: number, limit: number): number => {
  let ticks = 0;
  while (start + ticks < limit && src[start + ticks] === "`") ticks++;
  let i = start + ticks;
  while (i < limit) {
    if (src[i] === "`") {
      let run = 0;
      while (i + run < limit && src[i + run] === "`") run++;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i++;
    }
  }
  return start + ticks;
};

const skipHtmlTag = (src: string, start: number, limit: number): number => {
  if (start + 1 >= limit || !/[a-zA-Z!/]/.test(src[start + 1])) return -1;
  let i = start + 1;
  while (i < limit) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < limit && src[i] !== q) i++;
      if (i >= limit) return -1;
    } else if (ch === ">") {
      return i + 1;
    } else if (ch === "<") {
      return -1;
    }
    i++;
  }
  return -1;
};

const parseImageLabel = (src: string, openBracket: number): { raw: string; end: number } | null => {
  const len = src.length;
  let i = openBracket + 1;
  let depth = 1;
  while (i < len) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < len && ASCII_PUNCT.test(src[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const next = skipCodeSpan(src, i, len);
      if (next > i + 1 && src[next - 1] === "`") {
        i = next;
        continue;
      }
      i = next;
      continue;
    }
    if (ch === "<") {
      const afterTag = skipHtmlTag(src, i, len);
      if (afterTag !== -1) {
        i = afterTag;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return { raw: src.slice(openBracket + 1, i), end: i + 1 };
    }
    i++;
  }
  return null;
};

const locatePageImages = (markdown: string): LocatedImage[] => {
  const excluded: Array<[number, number]> = [];
  const definitions = new Map<string, { url: string; title: string | null }>();

  // Block-level pass: mask fenced/indented code blocks and collect link definitions.
  let pos = 0;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  let fenceStart = 0;
  let prevBlank = true;
  let listContentIndent = 0;

  while (pos < markdown.length) {
    const nl = markdown.indexOf("\n", pos);
    const lineEnd = nl === -1 ? markdown.length : nl + 1;
    const rawLine = markdown.slice(pos, nl === -1 ? markdown.length : nl).replace(/\r$/, "");

    let cursor = 0;
    let quoteDepth = 0;
    for (;;) {
      let sp = 0;
      while (cursor + sp < rawLine.length && sp < 3 && rawLine[cursor + sp] === " ") sp++;
      if (cursor + sp < rawLine.length && rawLine[cursor + sp] === ">") {
        quoteDepth++;
        cursor += sp + 1;
        if (cursor < rawLine.length && (rawLine[cursor] === " " || rawLine[cursor] === "\t")) cursor++;
      } else {
        break;
      }
    }
    const content = rawLine.slice(cursor);

    if (fenceChar) {
      if (quoteDepth < fenceQuoteDepth) {
        excluded.push([fenceStart, pos]);
        fenceChar = "";
      } else {
        const closeMatch = new RegExp(`^[ ]{0,3}(${fenceChar}{${fenceLen},})[ \\t]*$`).exec(content);
        if (closeMatch) {
          excluded.push([fenceStart, lineEnd]);
          fenceChar = "";
          prevBlank = false;
          pos = lineEnd;
          continue;
        }
        pos = lineEnd;
        continue;
      }
    }

    let afterList = content;
    const listMatch = /^([ ]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/.exec(content);
    if (listMatch) {
      listContentIndent = listMatch[1].length;
      afterList = content.slice(listMatch[1].length);
      prevBlank = false;
    } else if (/^[ \t]*$/.test(content)) {
      prevBlank = true;
      pos = lineEnd;
      continue;
    } else if (listContentIndent > 0 && content.startsWith(" ".repeat(listContentIndent))) {
      afterList = content.slice(listContentIndent);
    } else if (prevBlank) {
      listContentIndent = 0;
    }

    const openFence = /^[ ]{0,3}(`{3,}|~{3,})([^`]*)$/.exec(afterList);
    if (openFence && (openFence[1][0] === "~" || !openFence[2].includes("`"))) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      fenceQuoteDepth = quoteDepth;
      fenceStart = pos;
      prevBlank = false;
      pos = lineEnd;
      continue;
    }

    if (prevBlank && /^(?:    |\t)/.test(afterList)) {
      excluded.push([pos, lineEnd]);
      pos = lineEnd;
      continue;
    }

    const defMatch = /^[ ]{0,3}\[([^\]]+)\]:[ \t]*(.*)$/.exec(afterList);
    if (defMatch) {
      const defLabel = normalizeRefLabel(defMatch[1]);
      const restOffset = pos + (rawLine.length - afterList.length) + defMatch[0].length - defMatch[2].length;
      const parsed = parseDestinationAndTitle(markdown, restOffset, false);
      if (defLabel && parsed && parsed.href) {
        const tailEnd = markdown.indexOf("\n", parsed.end);
        const endLine = tailEnd === -1 ? markdown.length : tailEnd;
        if (/^[ \t\r]*$/.test(markdown.slice(parsed.end, endLine))) {
          if (!definitions.has(defLabel)) {
            definitions.set(defLabel, { url: parsed.href, title: parsed.title });
          }
          const exclEnd = tailEnd === -1 ? markdown.length : tailEnd + 1;
          excluded.push([pos, exclEnd]);
          prevBlank = false;
          pos = exclEnd;
          continue;
        }
      }
    }

    prevBlank = false;
    pos = lineEnd;
  }
  if (fenceChar) excluded.push([fenceStart, markdown.length]);

  let exIdx = 0;
  const isExcluded = (offset: number): number => {
    while (exIdx < excluded.length && excluded[exIdx][1] <= offset) exIdx++;
    if (exIdx < excluded.length && excluded[exIdx][0] <= offset) return excluded[exIdx][1];
    return -1;
  };

  const located: LocatedImage[] = [];
  let i = 0;
  while (i < markdown.length) {
    const skipTo = isExcluded(i);
    if (skipTo !== -1) {
      i = skipTo;
      continue;
    }
    const ch = markdown[i];
    if (ch === "\\" && i + 1 < markdown.length && ASCII_PUNCT.test(markdown[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      i = skipCodeSpan(markdown, i, markdown.length);
      continue;
    }
    if (ch === "!" && markdown[i + 1] === "[") {
      const label = parseImageLabel(markdown, i + 1);
      if (label) {
        const labelEnd = label.end;
        if (markdown[labelEnd] === "(") {
          const inline = parseDestinationAndTitle(markdown, labelEnd + 1, true);
          if (inline && inline.href) {
            located.push({ href: inline.href, title: inline.title, labelEnd, end: inline.end });
            i = inline.end;
            continue;
          }
        } else if (markdown[labelEnd] === "[") {
          const refLabel = parseImageLabel(markdown, labelEnd);
          if (refLabel) {
            const id = normalizeRefLabel(refLabel.raw || label.raw);
            const def = definitions.get(id);
            if (def?.url) {
              located.push({ href: def.url, title: def.title, labelEnd, end: refLabel.end });
              i = refLabel.end;
              continue;
            }
          }
        } else {
          const def = definitions.get(normalizeRefLabel(label.raw));
          if (def?.url) {
            located.push({ href: def.url, title: def.title, labelEnd, end: labelEnd });
            i = labelEnd;
            continue;
          }
        }
      }
    }
    i++;
  }
  return located;
};

const absoluteImageUrl = (href: string, baseUrl: string) => {
  try {
    const url = new URL(href, baseUrl || undefined);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

export const pageImageRefs = (markdown: string, baseUrl: string, limit = MAX_PAGE_IMAGES): PageImageRef[] => {
  const refs: PageImageRef[] = [];
  const seen = new Set<string>();
  for (const { href } of locatePageImages(markdown)) {
    if (!href || seen.has(href) || href.startsWith("/files/")) continue;
    const url = absoluteImageUrl(href, baseUrl);
    if (!url) continue;
    seen.add(href);
    refs.push({ href, url });
    if (refs.length >= limit) break;
  }
  return refs;
};

export const replacePageImageUrls = (
  markdown: string,
  uploaded: ReadonlyArray<{ href: string; url: string }>,
) => {
  const attachments = new Map(uploaded.map((image) => [image.href, image.url]));
  if (attachments.size === 0) return markdown;
  let result = markdown;
  for (const image of locatePageImages(markdown).reverse()) {
    const attachmentUrl = attachments.get(image.href);
    if (!attachmentUrl) continue;
    const title = image.title ? ` "${image.title.replace(/&/g, "&amp;").replace(/\r/g, "&#13;").replace(/\n/g, "&#10;").replace(/\|/g, "&#124;").replace(/["\\]/g, "\\$&")}"` : "";
    result = `${result.slice(0, image.labelEnd)}(${markdownDestination(attachmentUrl)}${title})${result.slice(image.end)}`;
  }
  return result;
};

/** Settles with `work`, or rejects as soon as `signal` aborts. */
const untilAborted = <T>(work: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });

/** Reads a response body, giving up as soon as it exceeds `maxBytes`. */
export const readBodyWithLimit = async (response: Response, maxBytes: number) => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > maxBytes ? null : bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

export type PageImageDownload = (
  image: PageImageRef,
  limits: { maxBytes: number; timeoutMs: number; signal: AbortSignal },
) => Promise<StoredImage | null>;

/**
 * Copies a saved clip's remote images into the note's own resources, then
 * rewrites the note to point at them. The note is already saved before this
 * runs: any image that cannot be downloaded or uploaded keeps its original
 * address, and a failed rewrite leaves the first version untouched.
 *
 * Images are downloaded and uploaded one at a time so at most one is held in
 * memory, and the byte and time limits cover the whole operation.
 */
export const embedPageImages = async (
  client: Pick<ImageNoteClient, "uploadImage" | "updateDoc">,
  input: {
    docId: string;
    markdown: string;
    /** The rev and updated_at returned when the document was created. */
    created: { rev: number; updated_at: number };
    images: readonly PageImageRef[];
    download: PageImageDownload;
    budgetMs?: number;
    transferBudgetMs?: number;
  },
) => {
  const total = input.images.length;
  if (total === 0) return { embedded: 0, total };
  const startedAt = Date.now();
  const transferDeadline = startedAt + (input.transferBudgetMs ?? PAGE_IMAGE_TRANSFER_BUDGET_MS);
  const transfers = AbortSignal.timeout(input.transferBudgetMs ?? PAGE_IMAGE_TRANSFER_BUDGET_MS);
  const workflow = AbortSignal.timeout(input.budgetMs ?? PAGE_IMAGE_BUDGET_MS);

  const uploaded: Array<{ href: string; url: string }> = [];
  let remainingBytes = MAX_PAGE_IMAGE_TOTAL_BYTES;
  for (const image of input.images.slice(0, MAX_PAGE_IMAGES)) {
    if (transfers.aborted || remainingBytes <= 0) break;
    try {
      const maxBytes = Math.min(MAX_IMAGE_BYTES, remainingBytes);
      const timeoutMs = Math.min(PAGE_IMAGE_REQUEST_TIMEOUT_MS, transferDeadline - Date.now());
      const file = await untilAborted(input.download(image, { maxBytes, timeoutMs, signal: transfers }), transfers);
      if (!file || file.bytes.byteLength > maxBytes) continue;
      const attachment = await untilAborted(client.uploadImage({
        bytes: file.bytes,
        mimeType: file.mimeType,
        filename: filenameForImage(image.url, file.mimeType),
      }, transfers), transfers);
      remainingBytes -= file.bytes.byteLength;
      if (attachment.url) uploaded.push({ href: image.href, url: attachment.url });
    } catch {
      // Keep the remote address for this image.
    }
  }
  if (uploaded.length === 0) return { embedded: 0, total };

  try {
    await untilAborted(client.updateDoc(input.docId, {
      markdown: replacePageImageUrls(input.markdown, uploaded),
      base_updated_at: input.created.updated_at,
      base_rev: input.created.rev,
    }, workflow), workflow);
  } catch {
    // Someone edited the document in Cairn (409) or the server timed out:
    // keep their version safe instead of overwriting manual edits.
    return { embedded: 0, total };
  }
  return { embedded: uploaded.length, total };
};

// Runs in the clipped page so same-origin and CORS-enabled images can be read
// with the page's own session when the extension itself cannot fetch them.
// Keep this function free of closures: Chrome serializes it with toString().
export async function readPageImageInPage(
  url: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ base64: string; type: string } | null> {
  const deadline = Date.now() + timeoutMs;
  for (const credentials of ["include", "omit"] as const) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    try {
      const response = await fetch(url, { credentials, signal: AbortSignal.timeout(remaining) });
      if (!response.ok) continue;
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) return null;
      if (!response.body) return null;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
      if (size === 0) return null;
      const blob = new Blob(chunks as BlobPart[]);
      const base64 = await new Promise<string>((resolve, reject) => {
        const fileReader = new FileReader();
        fileReader.onload = () => resolve(String(fileReader.result).replace(/^data:[^,]*,/, ""));
        fileReader.onerror = () => reject(fileReader.error);
        fileReader.readAsDataURL(blob);
      });
      return { base64, type: response.headers.get("content-type") ?? "" };
    } catch {
      // Try the next credentials mode, then give up on this image.
    }
  }
  return null;
}
