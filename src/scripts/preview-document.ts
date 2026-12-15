import { PREVIEW_CSP } from "./preview-security";

/* ------------------------ untrusted preview hardening --------------------- */
// Preview demos run in a sandboxed iframe (scripts + same-origin so
// localStorage works). CSP / nav guard / allow= limit network gadgets and
// browser capabilities; form posts and nested frames stay blocked.
//
// In-app previews load /preview-frame over HTTP so they get PREVIEW_CSP from
// response headers and do NOT inherit the parent page CSP (srcdoc/blob would).
// The parent postMessages the hardened HTML into that frame after it boots.
//
// Blob "open in new tab" wrappers must NOT set a restrictive CSP either —
// their nested srcdoc inherits the wrapper policy.

export const PREVIEW_FALLBACK_BACKGROUND = "#080a08";
// Thin scrollbars whose track takes the demo's own background: Chrome does not
// paint the page under the root scrollbar, so a transparent track would show
// the iframe behind it. The thumb only shows while the pointer is over the demo.
const PREVIEW_SCROLLBARS =
  "html{scrollbar-width:thin;scrollbar-color:rgba(128,128,128,.5) var(--ib-track,transparent)}" +
  "html:not(:hover){scrollbar-color:transparent var(--ib-track,transparent)}" +
  "::-webkit-scrollbar{width:8px;height:8px}" +
  "::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:var(--ib-track,transparent)}" +
  "::-webkit-scrollbar-thumb{background:rgba(128,128,128,.5);border-radius:999px;border:2px solid transparent;background-clip:padding-box}" +
  "html:not(:hover)::-webkit-scrollbar-thumb{background:transparent}";

// Reads the painted background (html first, then body) into --ib-track.
const PREVIEW_SCROLLBAR_TRACK = `<script>(function(){function bg(el){var c=el&&getComputedStyle(el).backgroundColor;return c&&c!=="transparent"&&c!=="rgba(0, 0, 0, 0)"?c:""}function track(){var root=document.documentElement;root.style.setProperty("--ib-track",bg(root)||bg(document.body)||"#fff")}track();addEventListener("load",track)})()</scr` + `ipt>`;

// Tiny bridge injected into a preview so scroll-link can drive it via postMessage
// (cross-frame; we drive scroll via postMessage rather than touching the frame DOM).
function scrollBridge(id: string): string {
  return `<script>(function(){var ID=${JSON.stringify(id)},lock=false;function engage(){lock=false;parent.postMessage({__ab:"engage",id:ID},"*")}["wheel","touchstart","pointerdown","keydown"].forEach(function(type){addEventListener(type,engage,{passive:true})});addEventListener("scroll",function(){if(lock)return;var h=document.documentElement.scrollHeight-innerHeight;parent.postMessage({__ab:"scroll",id:ID,ratio:h>0?scrollY/h:0},"*")},{passive:true});addEventListener("message",function(e){var d=e.data;if(d&&d.__ab==="set"&&d.id!==ID){lock=true;var root=document.documentElement,behavior=root.style.scrollBehavior,h=root.scrollHeight-innerHeight;root.style.scrollBehavior="auto";scrollTo(0,(d.ratio||0)*h);requestAnimationFrame(function(){root.style.scrollBehavior=behavior});setTimeout(function(){lock=false},120)}})})()</scr`+`ipt>`;
}

// Stops ordinary links and submissions from replacing the preview with a
// phishing page. The sandbox remains the primary boundary for scripted escape.
const PREVIEW_NAVIGATION_GUARD = `<script>(function(){var XLINK="http://www.w3.org/1999/xlink";function blockedLink(target){var link=target&&target.closest&&target.closest("a,area");if(!link)return false;link.removeAttribute("ping");var href=(link.getAttribute("href")||link.getAttributeNS(XLINK,"href")||"").trim();if(href!==""&&href.charAt(0)!=="#")return true;return false}addEventListener("click",function(event){if(blockedLink(event.target))event.preventDefault()},true);addEventListener("auxclick",function(event){if(blockedLink(event.target))event.preventDefault()},true);addEventListener("submit",function(event){event.preventDefault()},true)})()</scr`+`ipt>`;

/** Strip navigation gadgets that can leave the srcdoc document before CSP helps. */
function stripPreviewNavigationGadgets(code: string): string {
  return code
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<area\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(["']?)refresh\1[^>]*>/gi, "")
    .replace(
      /<link\b(?=[^>]*\brel\s*=\s*(?:"[^"]*\b(?:preconnect|dns-prefetch|prefetch|prerender|modulepreload)\b[^"]*"|'[^']*\b(?:preconnect|dns-prefetch|prefetch|prerender|modulepreload)\b[^']*'|[^\s>]*(?:preconnect|dns-prefetch|prefetch|prerender|modulepreload)[^\s>]*))[^>]*>/gi,
      "",
    );
}

/**
 * Prepare untrusted HTML for preview: strip navigation gadgets, force a strict
 * CSP, and optionally inject the scroll-sync bridge.
 */
export function hardenPreviewDocument(
  code: string,
  options: { bridgeId?: string; background?: string | null } = {},
): string {
  const untrusted = stripPreviewNavigationGadgets(code);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  // `null` leaves the root unpainted, so a demo's body background reaches the
  // canvas (and the scrollbar gutter) instead of a fallback strip.
  const background =
    options.background === null ? "" : `background:${options.background ?? PREVIEW_FALLBACK_BACKGROUND}`;
  // Thin, neutral scrollbars that sit on light and dark demos alike. Demo CSS
  // comes later in the document, so a demo can still style its own.
  const fallbackStyle = `<style>html,body{min-height:100%;${background}}${PREVIEW_SCROLLBARS}</style>`;
  const securityBootstrap = `${cspMeta}${fallbackStyle}${PREVIEW_NAVIGATION_GUARD}`;
  const withoutDoctype = untrusted.replace(/<!doctype\b[^>]*>/gi, "");
  const htmlAttrs = withoutDoctype.match(/<html\b([^>]*)>/i)?.[1] || "";
  const completeDocument = withoutDoctype.match(
    /<head\b[^>]*>([\s\S]*?)<\/head>[\s\S]*?<body\b([^>]*)>([\s\S]*?)<\/body>/i,
  );
  // Rebuild complete documents so no attacker-controlled bytes can execute
  // before the CSP meta. Fragments are nested inside a fresh, protected body.
  let doc = completeDocument
    ? `<!DOCTYPE html><html${htmlAttrs}><head>${securityBootstrap}${completeDocument[1]}</head><body${completeDocument[2]}>${completeDocument[3]}</body></html>`
    : `<!DOCTYPE html><html${htmlAttrs}><head>${securityBootstrap}</head><body>${withoutDoctype}</body></html>`;

  if (options.bridgeId) {
    const bridge = scrollBridge(options.bridgeId);
    doc = doc.includes("</body>")
      ? doc.replace("</body>", `${bridge}</body>`)
      : `${doc}${bridge}`;
  }
  // Tell the parent the demo document is in place (used to fade the iframe in).
  // Prefer a painted signal over iframe "load", which also fires for the
  // /preview-frame bootstrap before document.write.
  const painted =
    PREVIEW_SCROLLBAR_TRACK + `<script>parent.postMessage({__ab:"preview-painted"},"*")</scr` + `ipt>`;
  doc = doc.includes("</body>")
    ? doc.replace("</body>", `${painted}</body>`)
    : `${doc}${painted}`;
  return doc;
}
