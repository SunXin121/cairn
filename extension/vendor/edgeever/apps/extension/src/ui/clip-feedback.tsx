// Zero-framework Shadow DOM toast notification (~1.5 KB vs 256 KB React + Sonner).
// Re-injection reuses the mounted Shadow DOM host without re-allocating DOM nodes.

type Kind = "normal" | "success" | "error";

const notificationDuration: Record<Kind, number> = {
  normal: 4000,
  success: 4000,
  error: 6000,
};

const TOAST_CSS = `
:host{all:initial!important}
.region{position:fixed;top:16px;right:16px;z-index:2147483647;pointer-events:none;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.toast{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;max-width:356px;min-width:220px;padding:12px 14px;border-radius:10px;border:1px solid #e2e8f0;background:#fff;color:#0f172a;box-shadow:0 8px 24px rgba(15,23,42,.14);font-size:13px;line-height:1.45;transition:opacity .15s ease,transform .15s ease}
.toast[data-hidden="true"]{display:none}
.toast[data-kind="error"]{border-color:#fecaca;background:#fef2f2;color:#991b1b}
.toast[data-kind="success"]{border-color:#bbf7d0;background:#f0fdf4;color:#14532d}
.dot{width:8px;height:8px;margin-top:5px;border-radius:999px;flex-shrink:0;background:#64748b}
.toast[data-kind="success"] .dot{background:#16a34a}
.toast[data-kind="error"] .dot{background:#dc2626}
.msg{flex:1;word-break:break-word}
.close{appearance:none;border:0;background:transparent;color:inherit;opacity:.65;cursor:pointer;padding:0 2px;font-size:15px;line-height:1}
.close:hover{opacity:1}
@media(prefers-reduced-motion:reduce){.toast{transition:none}}
`;

const scope = globalThis as typeof globalThis & {
  __edgeeverImageClipPayload?: { action?: string; message?: string; kind?: string; closeLabel?: string; regionLabel?: string };
  __edgeeverClipFeedback?: { host: HTMLElement; show: (message: string, kind: Kind) => void; dispose: () => void };
};

const payload = scope.__edgeeverImageClipPayload;
delete scope.__edgeeverImageClipPayload;

if (payload?.action === "toast") {
  let service = scope.__edgeeverClipFeedback;
  if (!service?.host.isConnected) {
    service?.dispose();
    const host = document.createElement("div");
    host.id = "edgeever-clipper-toast";
    host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = TOAST_CSS;

    const region = document.createElement("div");
    region.className = "region";
    region.setAttribute("data-sonner-toaster", "true");
    region.setAttribute("role", "region");
    if (payload.regionLabel) region.setAttribute("aria-label", payload.regionLabel);

    const card = document.createElement("div");
    card.className = "toast";
    card.setAttribute("role", "status");
    card.setAttribute("aria-live", "polite");
    card.setAttribute("aria-atomic", "true");
    card.setAttribute("data-hidden", "true");

    const dot = document.createElement("span");
    dot.className = "dot";
    dot.setAttribute("aria-hidden", "true");

    const msg = document.createElement("span");
    msg.className = "msg";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close";
    closeBtn.textContent = "\u00d7";
    if (payload.closeLabel) closeBtn.setAttribute("aria-label", payload.closeLabel);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const hide = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      card.setAttribute("data-hidden", "true");
    };
    closeBtn.addEventListener("click", hide);

    card.append(dot, msg, closeBtn);
    region.appendChild(card);
    shadow.append(style, region);
    (document.documentElement ?? document.body).appendChild(host);

    service = {
      host,
      show(message, kind) {
        if (timer) clearTimeout(timer);
        card.setAttribute("data-kind", kind);
        card.setAttribute("data-hidden", "false");
        msg.textContent = message;
        timer = setTimeout(hide, notificationDuration[kind]);
      },
      dispose() {
        if (timer) clearTimeout(timer);
        host.remove();
      },
    };
    scope.__edgeeverClipFeedback = service;
  }
  const kind: Kind = payload.kind === "error" ? "error" : payload.kind === "normal" ? "normal" : "success";
  service.show(typeof payload.message === "string" ? payload.message : "", kind);
}
export {};
