/* =========================================================================
   Syntax highlighting. Kept in its own module so highlight.js (~42KB min)
   loads on demand via dynamic import — only for read-only code views.
   ========================================================================= */
import hljs from "highlight.js/lib/core";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import javascript from "highlight.js/lib/languages/javascript";

// css/javascript act as sublanguages of xml for embedded <style>/<script>.
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("css", css);
hljs.registerLanguage("javascript", javascript);

export function highlightCode(code: string): string {
  try {
    return hljs.highlight(code, { language: "xml" }).value;
  } catch {
    return code.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  }
}

// Re-balance highlight.js output line by line so we can prefix line numbers
// without breaking spans that span multiple lines.
function splitHighlightedLines(html: string): string[] {
  const open: string[] = [];
  return html.split("\n").map((raw) => {
    const prefix = open.join("");
    const re = /(<span\b[^>]*>)|(<\/span>)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      if (m[1]) open.push(m[1]);
      else open.pop();
    }
    return prefix + raw + "</span>".repeat(open.length);
  });
}
function numberedCodeHTML(highlighted: string): string {
  return `<div class="code-block">${splitHighlightedLines(highlighted)
    .map(
      (l, i) =>
        `<div class="code-line"><span class="code-ln">${i + 1}</span><span class="code-src language-html">${l || " "}</span></div>`,
    )
    .join("")}</div>`;
}

export function renderHighlightedCode(block: HTMLElement) {
  block.innerHTML = numberedCodeHTML(highlightCode(block.textContent ?? ""));
  block.removeAttribute("data-highlight");
}
