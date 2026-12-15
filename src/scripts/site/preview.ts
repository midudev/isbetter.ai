import { hardenPreviewDocument } from "../preview-document";
import { PREVIEW_ALLOW, PREVIEW_FRAME_PATH, PREVIEW_SANDBOX } from "../preview-security";

/*
 * Recorded outputs are still untrusted model code: they load in /preview-frame
 * (its own PREVIEW_CSP, sandboxed) and receive the hardened document by
 * postMessage, exactly like the playground does.
 */

const frames = new Map<HTMLIFrameElement, string>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (data?.__ab !== "preview-ready" && data?.__ab !== "preview-painted") return;
    for (const [frame, html] of frames) {
      if (!frame.isConnected) {
        frames.delete(frame);
        continue;
      }
      if (frame.contentWindow !== event.source) continue;
      if (data.__ab === "preview-ready") frame.contentWindow?.postMessage({ __ab: "preview-html", html }, "*");
      if (data.__ab === "preview-painted") frame.classList.add("is-painted");
      return;
    }
  });
}

export function createPreviewFrame(code: string, title: string): HTMLIFrameElement {
  listen();
  const frame = document.createElement("iframe");
  frame.className = "preview-frame";
  frame.title = title;
  frame.setAttribute("sandbox", PREVIEW_SANDBOX);
  frame.setAttribute("allow", PREVIEW_ALLOW);
  frame.setAttribute("referrerpolicy", "no-referrer");
  frames.set(frame, hardenPreviewDocument(code, { background: null }));
  frame.src = PREVIEW_FRAME_PATH;
  return frame;
}

/** Re-run a preview from scratch (games, animations). */
export function restartPreviewFrame(frame: HTMLIFrameElement) {
  frame.classList.remove("is-painted");
  frame.src = `${PREVIEW_FRAME_PATH}?t=${Date.now()}`;
}

/**
 * Thumbnails render at desktop size and shrink to their cell. They only boot
 * when scrolled near the viewport, so a gallery doesn't run every demo at once.
 */
export function mountThumbnails(
  root: ParentNode,
  loadCode: (thumb: HTMLElement, signal: AbortSignal) => Promise<string | null>,
) {
  const resize = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      (entry.target as HTMLElement).style.setProperty("--s", String(Math.max(width / 1280, height / 800)));
    }
  });
  // These are non-interactive thumbnails. Dispose distant demos (including
  // their timers, WebGL contexts and HTML) and re-use the HTTP cache on return.
  const active = new Map<HTMLElement, AbortController>();
  const visible = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const thumb = entry.target as HTMLElement;
        if (!entry.isIntersecting) {
          active.get(thumb)?.abort();
          active.delete(thumb);
          const frame = thumb.querySelector("iframe");
          if (frame) {
            frames.delete(frame);
            frame.remove();
          }
          continue;
        }
        thumb.classList.remove("is-failed");
        const controller = new AbortController();
        active.set(thumb, controller);
        loadCode(thumb, controller.signal)
          .then((code) => {
            if (!code || controller.signal.aborted) return;
            const frame = createPreviewFrame(code, thumb.dataset.label ?? "Preview");
            frame.tabIndex = -1;
            frame.setAttribute("aria-hidden", "true");
            thumb.append(frame);
          })
          .catch(() => {
            if (!controller.signal.aborted) thumb.classList.add("is-failed");
          });
      }
    },
    { rootMargin: "200px" },
  );
  root.querySelectorAll<HTMLElement>("[data-thumb]").forEach((thumb) => {
    resize.observe(thumb);
    visible.observe(thumb);
  });
}
