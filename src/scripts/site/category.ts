import { categoryChip } from "./format";

/*
 * Category tags: a 7×7 pixel icon next to the label, drawn on the same grid
 * as the logo so they read as part of the brand.
 */
const ICONS: Record<string, string[]> = {
  classic: [".XXXXX.", "X.....X", "X.....X", "X.....X", ".XXXXX.", "..X....", ".X....."],
  landing: ["XXXXXXX", "XXXXXXX", "X.....X", "X.....X", "X.....X", "X.....X", "XXXXXXX"],
  game: [".......", ".X...X.", ".XXXXX.", "XX.X.XX", "XXXXXXX", "X.X.X.X", "......."],
  "3d": ["...X...", ".XX.XX.", "X..X..X", "X..X..X", "X..X..X", ".XX.XX.", "...X..."],
  svg: ["...X...", "..X.X..", "..X.X..", ".X.X.X.", ".X...X.", "..XXX..", "...X..."],
  animation: ["X......", "XXX....", "XXXXX..", "XXXXXXX", "XXXXX..", "XXX....", "X......"],
};
const FALLBACK = [".......", ".XXXXX.", ".X...X.", ".X...X.", ".X...X.", ".XXXXX.", "......."];

const iconPath = (rows: string[]) =>
  rows.flatMap((row, y) => [...row].map((cell, x) => (cell === "X" ? `M${x} ${y}h1v1h-1z` : ""))).join("");

/** Inner HTML of a `.tag` element (icon + label). Labels are known strings. */
export function categoryTagHTML(category: string): string {
  const label = categoryChip(category).replace(/[<>&"]/g, "");
  return `<svg class="tag-icon" viewBox="0 0 7 7" aria-hidden="true" shape-rendering="crispEdges"><path d="${iconPath(ICONS[category] ?? FALLBACK)}"/></svg><span class="tag-label">${label}</span>`;
}

/** Short prompts read as a headline; long instructions as a paragraph. */
export const promptSize = (prompt: string) => (prompt.length <= 110 ? "short" : "long");
