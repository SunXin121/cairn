// Lightweight worker-safe HTML-to-DOM parser for MV3 Service Workers where
// DOMParser and document do not exist, eliminating the 235 KB @mixmark-io/domino bundle.

const VOID_TAGS = new Set([
  "AREA", "BASE", "BR", "COL", "COMMAND", "EMBED", "HR", "IMG",
  "INPUT", "KEYGEN", "LINK", "META", "PARAM", "SOURCE", "TRACK", "WBR",
]);

const AUTO_CLOSE_P = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DETAILS", "DIV", "DL",
  "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3",
  "H4", "H5", "H6", "HEADER", "HGROUP", "HR", "MAIN", "MENU", "NAV", "OL",
  "P", "PRE", "SECTION", "TABLE", "UL",
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  ldquo: "\u201c",
  rdquo: "\u201d",
  lsquo: "\u2018",
  rsquo: "\u2019",
};

const decodeHtml = (raw: string): string => {
  if (!raw || !raw.includes("&")) return raw;
  return raw.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z0-9]+));/g, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    const k = String(named).toLowerCase();
    return Object.hasOwn(NAMED_HTML_ENTITIES, k) ? NAMED_HTML_ENTITIES[k] : full;
  });
};

class LiteNode {
  nodeType: number;
  nodeName: string;
  parentNode: LiteElement | null = null;
  previousSibling: LiteNode | null = null;
  nextSibling: LiteNode | null = null;
  childNodes: LiteNode[] = [];

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get firstChild(): LiteNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): LiteNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
}

class LiteText extends LiteNode {
  private _text: string;

  constructor(text: string, isComment = false) {
    super(isComment ? 8 : 3, isComment ? "#comment" : "#text");
    this._text = text;
  }

  get data(): string { return this._text; }
  set data(v: string) { this._text = v; }
  get nodeValue(): string { return this._text; }
  set nodeValue(v: string) { this._text = v; }
  get textContent(): string { return this.nodeType === 3 ? this._text : ""; }
  set textContent(v: string) { this._text = v; }

  cloneNode(): LiteText {
    return new LiteText(this._text, this.nodeType === 8);
  }
}

class LiteElement extends LiteNode {
  tagName: string;
  private attrs = new Map<string, string>();

  constructor(tagName: string) {
    const upper = tagName.toUpperCase();
    super(1, upper);
    this.tagName = upper;
  }

  get nodeValue(): null { return null; }

  get children(): LiteElement[] {
    return this.childNodes.filter((n): n is LiteElement => n.nodeType === 1);
  }

  get firstElementChild(): LiteElement | null {
    for (const c of this.childNodes) if (c.nodeType === 1) return c as LiteElement;
    return null;
  }

  get lastElementChild(): LiteElement | null {
    for (let i = this.childNodes.length - 1; i >= 0; i--) {
      if (this.childNodes[i].nodeType === 1) return this.childNodes[i] as LiteElement;
    }
    return null;
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries(), ([name, value]) => ({ name, value }));
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  get textContent(): string {
    let out = "";
    for (const c of this.childNodes) {
      if (c.nodeType === 3) out += (c as LiteText).data;
      else if (c.nodeType === 1) out += (c as LiteElement).textContent;
    }
    return out;
  }

  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new LiteText(v));
  }

  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrStr = Array.from(this.attrs.entries())
      .map(([k, v]) => ` ${k}="${v.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
      .join("");
    if (VOID_TAGS.has(this.tagName)) return `<${tag}${attrStr}>`;
    const inner = this.childNodes
      .map((c) => c.nodeType === 1 ? (c as LiteElement).outerHTML : c.nodeType === 3 ? (c as LiteText).data : "")
      .join("");
    return `<${tag}${attrStr}>${inner}</${tag}>`;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), value);
  }

  getAttribute(name: string): string | null {
    const val = this.attrs.get(name.toLowerCase());
    return val === undefined ? null : val;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  private relink(): void {
    for (let i = 0; i < this.childNodes.length; i++) {
      const c = this.childNodes[i];
      c.parentNode = this;
      c.previousSibling = i > 0 ? this.childNodes[i - 1] : null;
      c.nextSibling = i + 1 < this.childNodes.length ? this.childNodes[i + 1] : null;
    }
  }

  appendChild<T extends LiteNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    const prev = this.lastChild;
    child.parentNode = this;
    child.previousSibling = prev;
    child.nextSibling = null;
    if (prev) prev.nextSibling = child;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends LiteNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) throw new Error("NotFoundError");
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    child.previousSibling = null;
    child.nextSibling = null;
    this.relink();
    return child;
  }

  getElementsByTagName(tagName: string): LiteElement[] {
    const target = tagName.toUpperCase();
    const out: LiteElement[] = [];
    const visit = (el: LiteElement) => {
      for (const c of el.childNodes) {
        if (c.nodeType === 1) {
          const ce = c as LiteElement;
          if (target === "*" || ce.tagName === target) out.push(ce);
          visit(ce);
        }
      }
    };
    visit(this);
    return out;
  }

  cloneNode(deep = false): LiteElement {
    const copy = new LiteElement(this.tagName);
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    if (deep) {
      for (const c of this.childNodes) {
        copy.appendChild(c.nodeType === 1 ? (c as LiteElement).cloneNode(true) : (c as LiteText).cloneNode());
      }
    }
    return copy;
  }
}

const parseLiteBody = (html: string): LiteElement => {
  const body = new LiteElement("BODY");
  const stack: LiteElement[] = [body];
  const tokenRe = /<!--([\s\S]*?)-->|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"'=<>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>|([^<]+)/g;
  const attrRe = /([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[1] !== undefined) {
      stack[stack.length - 1].appendChild(new LiteText(m[1], true));
    } else if (m[2] !== undefined) {
      const closeTag = m[2].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[3] !== undefined) {
      const openTag = m[3].toUpperCase();
      const rawAttrs = m[4] || "";
      const selfClose = Boolean(m[5]) || VOID_TAGS.has(openTag);
      const top = stack[stack.length - 1];
      if (top.tagName === "P" && AUTO_CLOSE_P.has(openTag)) {
        stack.pop();
      } else if (top.tagName === "LI" && openTag === "LI") {
        stack.pop();
      }
      const el = new LiteElement(openTag);
      attrRe.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const val = am[2] ?? am[3] ?? am[4] ?? "";
        el.setAttribute(am[1], decodeHtml(val));
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    } else if (m[6] !== undefined) {
      stack[stack.length - 1].appendChild(new LiteText(decodeHtml(m[6])));
    }
  }
  return body;
};

export const parseWorkerHtmlBody = (html: string): HTMLElement => {
  if (typeof DOMParser !== "undefined") {
    return new DOMParser().parseFromString(html, "text/html").body;
  }
  if (typeof document !== "undefined" && document?.implementation?.createHTMLDocument) {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = html;
    return doc.body;
  }
  return parseLiteBody(html) as unknown as HTMLElement;
};
