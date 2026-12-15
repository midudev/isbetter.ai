const CATEGORY_LABELS: Record<string, string> = {
  all: "All",
  visual: "Visual",
  text: "Text",
  landing: "Landing pages",
  game: "Games",
  "3d": "3D",
  svg: "SVG",
  animation: "Animations",
  classic: "Classics",
};

export const categoryLabel = (category: string) =>
  CATEGORY_LABELS[category] ??
  category.replace(/[-_]+/g, " ").replace(/^\w/, (char) => char.toUpperCase());

/** Singular label for a chip on a single prompt ("Landing page", "Game"). */
export const categoryChip = (category: string) =>
  ({ landing: "Landing page", game: "Game", classic: "Classic", animation: "Animation" })[category] ??
  categoryLabel(category);

export const formatCost = (value: number | null | undefined) => {
  if (value == null) return "–";
  if (value === 0) return "$0";
  if (value < 0.001) return "<$0.001";
  return value < 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`;
};

export const formatSeconds = (ms: number | null | undefined) =>
  ms == null ? "–" : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

export const formatInt = (value: number) => Math.round(value).toLocaleString("en-US");

export function timeAgo(timestamp: number | null, now = Date.now()) {
  if (!timestamp) return null;
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export const formatDate = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** `provider::model/id` → `model/id`, which is what brand lookup expects. */
export const modelIdFromKey = (modelKey: string) => modelKey.split("::").pop() ?? modelKey;
