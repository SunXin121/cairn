export const parseInertBody = (html: string, ownerDoc?: Document): HTMLElement => {
  if (typeof DOMParser !== "undefined") {
    return new DOMParser().parseFromString(html, "text/html").body;
  }
  const base = ownerDoc ?? (typeof document !== "undefined" ? document : undefined);
  const inert = base?.implementation?.createHTMLDocument("");
  if (!inert) throw new Error("Inert HTML parser unavailable");
  inert.body.innerHTML = html;
  return inert.body;
};
