import TurndownService from "turndown";
import { tables } from "@joplin/turndown-plugin-gfm";
import {
  clipDateTimeText,
  isPlatformClip,
  markdownText,
  markdownUrl,
  PLATFORM_MENUS,
  platformTarget,
  publishedTimeText,
  safePlatformUrl,
  socialPlatform,
  type ClipPlatform,
  type PlatformClip,
  type PlatformLabels,
  type PlatformRead,
  type PlatformTarget,
  type PublishedTime,
} from "./platform-target";

export {
  clipDateTimeText,
  isPlatformClip,
  markdownText,
  markdownUrl,
  PLATFORM_MENUS,
  platformTarget,
  publishedTimeText,
  safePlatformUrl,
  socialPlatform,
  type ClipPlatform,
  type PlatformClip,
  type PlatformLabels,
  type PlatformRead,
  type PlatformTarget,
  type PublishedTime,
};

export const platformText = (node: Node | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();

/** New vertical readers must not restore content hidden by a site's CSS. */
export const platformElementHidden = (node: Element): boolean => {
  let visibility = node.ownerDocument.defaultView?.getComputedStyle?.(node).visibility;
  for (let current: Element | null = node; current; current = current.parentElement) {
    if (current.matches('[hidden], [aria-hidden="true"]')) return true;
    const style = current.ownerDocument.defaultView?.getComputedStyle?.(current)
      || (current as HTMLElement).style;
    if (style?.display === "none") return true;
    if (!visibility && style?.visibility && style.visibility !== "inherit") visibility = style.visibility;
  }
  return visibility === "hidden" || visibility === "collapse";
};

export const platformReadableCopy = (node: Element): Element => {
  const getComputed = node.ownerDocument.defaultView?.getComputedStyle;
  let inheritedVis = "";
  for (let anc = node.parentElement; anc; anc = anc.parentElement) {
    if (anc.matches('[hidden], [aria-hidden="true"]')) return node.cloneNode(false) as Element;
    const ancStyle = getComputed ? getComputed(anc) : (anc as HTMLElement).style;
    if (ancStyle?.display === "none") return node.cloneNode(false) as Element;
    if (!inheritedVis && ancStyle?.visibility && ancStyle.visibility !== "inherit") {
      inheritedVis = ancStyle.visibility;
    }
  }

  const buildVisibleTree = (original: Element, parentVis: string, isRoot: boolean): Element | null => {
    if (original.matches('[hidden], [aria-hidden="true"]')) {
      return isRoot ? (original.cloneNode(false) as Element) : null;
    }
    const style = getComputed ? getComputed(original) : (original as HTMLElement).style;
    if (style?.display === "none") return isRoot ? (original.cloneNode(false) as Element) : null;
    const vis = getComputed
      ? (style?.visibility || "")
      : (style?.visibility && style.visibility !== "inherit" ? style.visibility : parentVis);
    const visible = vis !== "hidden" && vis !== "collapse";

    const kept: Node[] = [];
    for (let child = original.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) {
        const sub = buildVisibleTree(child as Element, vis, false);
        if (sub) kept.push(sub);
      } else if (visible) {
        kept.push(child.cloneNode(false));
      }
    }
    if (!isRoot && !visible && kept.length === 0) return null;
    const shallow = original.cloneNode(false) as Element;
    for (const k of kept) shallow.appendChild(k);
    return shallow;
  };

  return buildVisibleTree(node, inheritedVis, true) || (node.cloneNode(false) as Element);
};

/** Keep the precision of the page's time; never substitute the capture time. */
export const publishedTime = (node: Element | null): PublishedTime | undefined => {
  if (!node) return undefined;
  const machine = (node.getAttribute("datetime") || node.getAttribute("title") || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(machine)) return { value: machine, precision: "date" };
  const normalized = machine.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/ (?=[+-]\d{2}:\d{2}$)/, "");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(normalized)) {
    return { value: normalized, precision: "datetime" };
  }
  const value = platformText(node);
  return value ? { value: value, precision: "relative" } : undefined;
};

/** Sanitizes a detached copy. Links and images never keep active protocols. */
export const platformHtmlCopy = (body: Element | DocumentFragment, baseUrl: string): Element | DocumentFragment => {
  const copy = body.cloneNode(true) as Element | DocumentFragment;
  Array.from(copy.querySelectorAll("script, style, noscript, template, iframe, object, embed, canvas, svg, video, audio, source, link, meta, form, input, button, textarea, select, [hidden], [aria-hidden='true']"))
    .forEach((node) => node.remove());
  for (const node of Array.from(copy.querySelectorAll("*"))) {
    for (const attribute of Array.from(node.attributes)) {
      if (/^on/i.test(attribute.name) || attribute.name === "style") node.removeAttribute(attribute.name);
    }
  }
  for (const link of Array.from(copy.querySelectorAll("a"))) {
    const url = safePlatformUrl(link.getAttribute("href") || "", baseUrl, true);
    if (url) link.setAttribute("href", markdownUrl(url));
    else link.removeAttribute("href");
  }
  for (const img of Array.from(copy.querySelectorAll("img"))) {
    const url = ["data-original", "data-src", "src"].map((name) => safePlatformUrl(img.getAttribute(name) || "", baseUrl)).find(Boolean);
    if (url) img.setAttribute("src", markdownUrl(url));
    else img.remove();
    img.removeAttribute("srcset");
  }
  return copy;
};

let cachedPlatformTurndown: TurndownService | null = null;
const getPlatformTurndown = (): TurndownService => {
  if (cachedPlatformTurndown) return cachedPlatformTurndown;
  const options: TurndownService.Options & { preserveTableHtml: boolean } = {
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    headingStyle: "atx",
    linkStyle: "inlined",
    preserveTableHtml: false,
  };
  const turndown = new TurndownService(options);
  turndown.use(tables);
  turndown.addRule("platformCjkStrong", {
    filter: ["strong", "b"],
    replacement: (content, node) => {
      const suffix = /^[\p{L}\p{N}]/u.test(node.nextSibling?.textContent || "")
        ? content.match(/[，。！？；：、]+$/u)?.[0] || "" : "";
      const text = suffix ? content.slice(0, -suffix.length) : content;
      return text.trim() ? `**${text}**${suffix}` : content;
    },
  });
  const escape = turndown.escape.bind(turndown);
  turndown.escape = (value) => escape(value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"))
    .replace(/^([ \t]*[A-Za-z]+)([.)])(?=\s)/gm, "$1\\$2");
  const oddPipeBackslashes = (value: string) => Array.from(value.matchAll(/(\\+)\|/g)).some(match => match[1].length % 2 === 1);
  const tableCodeText = (value: string) => turndown.escape(value).replace(/^[ \t]+|[ \t]+$/g, space =>
    space.replace(/ /g, "&#32;").replace(/\t/g, "&#9;"));
  turndown.addRule("platformTableCode", {
    filter: node => node.nodeName === "CODE" && !!(node as HTMLElement).closest("td,th") && oddPipeBackslashes(node.textContent || ""),
    replacement: (_content, node) => tableCodeText(node.textContent || ""),
  });
  turndown.addRule("platformCode", {
    filter: "pre",
    replacement: (_content, node) => {
      const element = node as HTMLElement;
      const code = element.querySelector("code");
      const language = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+-]+)(?=\s|$)/.exec(`${code?.className ?? ""} ${element.className}`)?.[1] || "";
      const text = (code ?? element).textContent?.replace(/\n$/, "") || "";
      if (element.closest("td,th")) return text.split("\n").map(line => {
        if (!line) return "";
        if (oddPipeBackslashes(line)) return tableCodeText(line);
        const fence = "`".repeat(Math.max(1, ...[...line.matchAll(/`+/g)].map(match => match[0].length + 1)));
        const pad = /^`|`$|^ .*?[^ ].* $/.test(line) ? " " : "";
        return `${fence}${pad}${line}${pad}${fence}`;
      }).join("\n");
      const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((match) => match[0].length + 1)));
      return `\n\n${fence}${language}\n${text}\n${fence}\n\n`;
    },
  });
  cachedPlatformTurndown = turndown;
  return turndown;
};

export const platformHtmlMarkdown = (body: Element | DocumentFragment, baseUrl: string): string => {
  const copy = body.ownerDocument.createElement("div");
  copy.appendChild(platformHtmlCopy(body, baseUrl));
  for (const table of Array.from(copy.querySelectorAll("table"))) {
    const head = Array.from(table.children).find(node => node.tagName === "THEAD");
    if (table.querySelector("[rowspan],[colspan]")) {
      const rows = Array.from(table.querySelectorAll("tr")).filter(row => row.closest("table") === table);
      const grid: Element[][] = rows.map(() => []);
      rows.forEach((row, index) => {
        let column = 0;
        let groupEnd = index + 1;
        while (groupEnd < rows.length && rows[groupEnd].parentElement === row.parentElement) groupEnd++;
        for (const cell of Array.from(row.children).filter(node => /^(TD|TH)$/.test(node.tagName))) {
          while (grid[index][column] !== undefined) column++;
          const width = (cell as HTMLTableCellElement).colSpan || 1;
          const height = cell.getAttribute("rowspan") === "0" ? groupEnd - index : (cell as HTMLTableCellElement).rowSpan || 1;
          for (let next = index; next < Math.min(groupEnd, index + height); next++) {
            grid[next][column] = next === index ? cell : cell.cloneNode(true) as Element;
            grid[next][column].removeAttribute("rowspan"); grid[next][column].removeAttribute("colspan");
            for (let offset = 1; offset < width; offset++) grid[next][column + offset] = body.ownerDocument.createElement(cell.tagName.toLowerCase());
          }
          column += width;
        }
      });
      rows.forEach((row, index) => {
        while (row.firstChild) row.removeChild(row.firstChild);
        for (let column = 0; column < grid[index].length; column++) {
          row.appendChild(grid[index][column] || body.ownerDocument.createElement("td"));
        }
      });
    }
    if (head) {
      let previous: Element = head;
      for (const row of Array.from(head.children).slice(1)) { table.insertBefore(row, previous.nextSibling); previous = row; }
    }
  }
  for (const caption of Array.from(copy.querySelectorAll("table > caption"))) {
    const paragraph = body.ownerDocument.createElement("p");
    while (caption.firstChild) paragraph.appendChild(caption.firstChild);
    const table = caption.parentElement!;
    table.parentNode!.insertBefore(paragraph, table);
    caption.remove();
  }
  return getPlatformTurndown().turndown(copy as HTMLElement).trim();
};
