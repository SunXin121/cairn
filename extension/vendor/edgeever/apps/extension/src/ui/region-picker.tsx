// Zero-framework Shadow DOM region picker (~18 KB total bundle vs 576 KB React+Domino+Radix)
// with requestAnimationFrame-throttled pointermove hover tracking.
import { t } from "../i18n";
import { regionMarkdown, regionWrapper, RegionSelection, selectableRegion } from "../region-selection";

type PickerService = { dispose: () => void; busy: () => boolean };
const scope = globalThis as typeof globalThis & { __edgeeverRegionPicker?: PickerService };

const PICKER_CSS = `
:host{all:initial!important}
.panel{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);width:min(580px,calc(100% - 24px));box-sizing:border-box;border-radius:12px;border:1px solid #e2e8f0;background:#fff;color:#0f172a;padding:16px;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;box-shadow:0 8px 32px rgba(7,19,11,.14);pointer-events:auto;z-index:1;outline:none}
.title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;line-height:1.3}
.hint{margin:6px 0 0;font-size:12px;line-height:20px;color:#64748b}
.bar{margin-top:12px;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 10px;border-radius:6px;border:1px solid #e2e8f0;background:#f1f5f9;color:#334155;font-size:12px;font-weight:500;cursor:pointer;font-family:inherit;transition:background-color .12s,color .12s}
.btn:hover:not(:disabled){background:#e2e8f0;color:#0f172a}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn-ghost{background:transparent;border-color:transparent;color:#475569}
.btn-ghost:hover:not(:disabled){background:#f8fafc;color:#0f172a}
.ms-auto{margin-inline-start:auto}
.status{margin:0;display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:20px;color:#525252}
.status:not(:empty){margin-top:12px}
.status[data-kind="error"]{color:#b91c1c}
svg{width:14px;height:14px;flex-shrink:0}
`;

const SVG_POINTER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/></svg>';
const SVG_LEFT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>';
const SVG_RIGHT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';
const SVG_SAVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/></svg>';
const SVG_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

export function startRegionPicker() {
  // A second activation must not unlock confirmation of an in-flight save.
  if (scope.__edgeeverRegionPicker?.busy()) return;
  scope.__edgeeverRegionPicker?.dispose();

  const pageUrl = location.href;
  const previousFocus = document.activeElement;
  const host = document.createElement("div");
  host.id = "edgeever-region-picker";
  host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483646!important;pointer-events:none!important;color-scheme:light!important";
  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = PICKER_CSS;

  const outline = document.createElement("div");
  outline.setAttribute("aria-hidden", "true");
  outline.style.cssText = "position:fixed;pointer-events:none;box-sizing:border-box;border:2px dashed #07130b;background:#07130b0a;display:none";

  const panel = document.createElement("section");
  panel.className = "panel";
  panel.setAttribute("role", "region");
  panel.setAttribute("tabindex", "-1");
  panel.setAttribute("aria-label", t("regionPickerTitle"));
  panel.setAttribute("lang", (chrome.i18n.getMessage("@@ui_locale") || "en").replace("_", "-"));
  panel.addEventListener("click", (event) => event.stopPropagation());

  const titleEl = document.createElement("div");
  titleEl.className = "title";
  const titleText = document.createElement("span");
  titleEl.innerHTML = SVG_POINTER;
  titleEl.appendChild(titleText);

  const hintEl = document.createElement("p");
  hintEl.className = "hint";

  const toolbar = document.createElement("div");
  toolbar.className = "bar";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", t("regionPickerTitle"));

  const mkBtn = (id: string, cls: string, iconHtml: string, label: string, onClick: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    if (id) b.id = id;
    b.className = cls;
    if (iconHtml) b.innerHTML = iconHtml;
    const span = document.createElement("span");
    span.textContent = label;
    b.appendChild(span);
    b.addEventListener("click", onClick);
    return b;
  };

  let hovered: HTMLElement | null = null;
  let selection: RegionSelection | null = null;
  let busy = false;
  let error = "";
  let disposed = false;
  let rafId = 0;
  let pendingMoveEvent: Event | null = null;
  const abort = new AbortController();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    abort.abort();
    host.remove();
    if (scope.__edgeeverRegionPicker === service) delete scope.__edgeeverRegionPicker;
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
  };
  const service: PickerService = { dispose, busy: () => busy };
  scope.__edgeeverRegionPicker = service;

  const target = () => selection?.element ?? hovered;
  const draw = () => {
    const element = target();
    if (!element?.isConnected) { outline.style.display = "none"; return; }
    const box = element.getBoundingClientRect();
    Object.assign(outline.style, {
      display: "block",
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
      borderStyle: selection ? "solid" : "dashed",
      boxShadow: selection ? "0 0 0 9999px #07130b14" : "none",
    });
  };

  const adjust = (direction: "parent" | "child" | "previousElementSibling" | "nextElementSibling") => {
    if (!selection || busy) return;
    if (direction === "parent" || direction === "child") selection[direction]();
    else selection.sibling(direction);
    error = "";
    draw();
    render();
  };

  const reselect = () => {
    selection = null;
    hovered = null;
    error = "";
    draw();
    render();
  };

  const save = async () => {
    if (!selection || busy || disposed) return;
    busy = true;
    error = "";
    render();
    try {
      if (location.href !== pageUrl) throw new Error(t("platformPageChanged"));
      const markdown = regionMarkdown(selection.element, pageUrl);
      if (!markdown) throw new Error(t("regionEmpty"));
      const response = await chrome.runtime.sendMessage({
        type: "saveRegionClip",
        page: {
          title: document.title.trim() || location.hostname,
          url: pageUrl,
          markdown,
          kind: "region",
        },
      });
      if (!response?.ok) throw new Error(response?.message || t("saveFailed"));
      dispose();
    } catch (failure) {
      error = failure instanceof Error ? failure.message : t("saveFailed");
    } finally {
      busy = false;
      if (!disposed) render();
    }
  };

  const expandBtn = mkBtn("", "btn", SVG_LEFT, t("regionExpand"), () => adjust("parent"));
  const shrinkBtn = mkBtn("", "btn", SVG_RIGHT, t("regionShrink"), () => adjust("child"));
  const reselectBtn = mkBtn("", "btn btn-ghost", "", t("regionReselect"), reselect);
  const saveBtn = mkBtn("region-save", "btn ms-auto", SVG_SAVE, t("regionSave"), () => void save());
  const cancelBtn = mkBtn("", "btn btn-ghost", SVG_CLOSE, t("regionCancel"), dispose);

  const statusEl = document.createElement("p");
  statusEl.id = "status";
  statusEl.className = "status";
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-atomic", "true");

  toolbar.append(expandBtn, shrinkBtn, reselectBtn, saveBtn, cancelBtn);
  panel.append(titleEl, hintEl, toolbar, statusEl);
  shadow.append(style, outline, panel);
  document.documentElement.appendChild(host);

  function render() {
    titleText.textContent = t(selection ? "regionSelected" : "regionPickerTitle");
    hintEl.textContent = t(selection ? "regionAdjustHint" : "regionPickHint");
    const showAdjust = Boolean(selection);
    expandBtn.style.display = showAdjust ? "" : "none";
    shrinkBtn.style.display = showAdjust ? "" : "none";
    reselectBtn.style.display = showAdjust ? "" : "none";
    expandBtn.disabled = busy || !selection?.canExpand;
    shrinkBtn.disabled = busy || !selection?.canShrink;
    reselectBtn.disabled = busy;
    saveBtn.disabled = !selection || busy;
    cancelBtn.disabled = busy;
    const msg = busy ? t("readingAndSaving") : error;
    statusEl.setAttribute("data-kind", error ? "error" : "normal");
    statusEl.textContent = msg;
  }

  const ours = (event: Event) => event.composedPath().includes(host);
  const regionAt = (event: Event) => {
    const element = event.composedPath().find((node) => node instanceof HTMLElement);
    return element instanceof HTMLElement && selectableRegion(element) ? regionWrapper(element) : null;
  };

  window.addEventListener("pointermove", (event) => {
    if (ours(event) || selection || busy) return;
    pendingMoveEvent = event;
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!pendingMoveEvent || selection || busy || disposed) return;
        const ev = pendingMoveEvent;
        pendingMoveEvent = null;
        hovered = regionAt(ev);
        draw();
      });
    }
  }, { capture: true, signal: abort.signal });

  const intercept = (event: Event) => {
    if (ours(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "click" && !selection && !busy) {
      hovered = regionAt(event);
      if (hovered?.isConnected) {
        selection = new RegionSelection(hovered);
        draw();
        render();
        saveBtn.focus({ preventScroll: true });
      }
    }
  };
  for (const name of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu"]) {
    window.addEventListener(name, intercept, { capture: true, signal: abort.signal });
  }
  window.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!busy) dispose();
      return;
    }
    if (!selection || busy) return;
    const directions = {
      ArrowLeft: "parent",
      ArrowRight: "child",
      ArrowUp: "previousElementSibling",
      ArrowDown: "nextElementSibling",
    } as const;
    if (event.key in directions) {
      event.preventDefault();
      event.stopImmediatePropagation();
      adjust(directions[event.key as keyof typeof directions]);
    } else if (event.key === "Enter" && (!ours(event) || shadow.activeElement === saveBtn)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void save();
    }
  }, { capture: true, signal: abort.signal });
  window.addEventListener("scroll", draw, { capture: true, passive: true, signal: abort.signal });
  window.addEventListener("resize", draw, { signal: abort.signal });
  for (const name of ["pagehide", "hashchange", "popstate"]) window.addEventListener(name, dispose, { signal: abort.signal });

  render();
  panel.focus({ preventScroll: true });
}
