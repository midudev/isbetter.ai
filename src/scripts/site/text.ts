export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
  );

const inline = (text: string) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<em>$2</em>");

/**
 * Small, safe markdown subset for text answers: headings, paragraphs, lists,
 * fenced code, inline code, bold and italics. Everything is escaped first.
 */
export function renderAnswer(text: string): string {
  const html: string[] = [];
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n?```[^\n]*\n?/);
  blocks.forEach((block, index) => {
    if (index % 2 === 1) {
      html.push(`<pre><code>${escapeHtml(block.replace(/\n$/, ""))}</code></pre>`);
      return;
    }
    for (const chunk of block.split(/\n{2,}/)) {
      const lines = chunk.split("\n").filter((line) => line.trim());
      if (!lines.length) continue;
      const heading = /^(#{1,4})\s+(.*)$/.exec(lines[0]);
      if (heading && lines.length === 1) {
        html.push(`<p class="answer-heading"><strong>${inline(heading[2])}</strong></p>`);
      } else if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
        html.push(`<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*[-*•]\s+/, ""))}</li>`).join("")}</ul>`);
      } else if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
        html.push(`<ol>${lines.map((line) => `<li>${inline(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`);
      } else {
        html.push(`<p>${lines.map(inline).join("<br>")}</p>`);
      }
    }
  });
  return html.join("");
}
