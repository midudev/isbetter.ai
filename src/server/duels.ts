/**
 * Blind A/B duels: two active runs of the same published prompt, shown without
 * any identity (no model, provider, metrics, cost, timings or run ids). The
 * pair travels to the vote endpoint inside an encrypted token.
 */

import { getSessionUser } from "./auth";
import { parseCategory, parseKind, type PromptKind } from "./catalog";
import { allRows, type Database } from "./db";
import { DUEL_TOKEN_TTL_MS, isDuelSecretConfigured, sealDuelToken } from "./duel-token";
import { HttpError, NO_STORE, json, notFound, respond } from "./http";
import { getRunOutput, type RecordingsBucket } from "./recordings";

export interface DuelCandidate {
  id: string;
  promptId: string;
  modelKey: string;
  outputKey: string;
}

export interface DuelPair {
  promptId: string;
  a: DuelCandidate;
  b: DuelCandidate;
  key: string;
}

/** The two run ids sorted and joined with "|" (stored as votes.pair_key). */
export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Prefer pairs with fewer votes: weight 1 / (1 + votes). */
export const pairWeight = (votes: number) => 1 / (1 + Math.max(0, votes));

function groupCandidates(candidates: DuelCandidate[]) {
  const byPrompt = new Map<string, DuelCandidate[]>();
  for (const candidate of candidates) {
    const list = byPrompt.get(candidate.promptId) ?? [];
    list.push(candidate);
    byPrompt.set(candidate.promptId, list);
  }
  return byPrompt;
}

/** Groups candidates by prompt into the pairs the user has not voted yet. */
export function eligiblePairs(
  candidates: DuelCandidate[],
  votedPairs: ReadonlySet<string> = new Set(),
): Map<string, DuelPair[]> {
  const result = new Map<string, DuelPair[]>();
  for (const [promptId, runs] of groupCandidates(candidates)) {
    const sorted = [...runs].sort((x, y) => x.id.localeCompare(y.id));
    const pairs: DuelPair[] = [];
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        if (sorted[i].modelKey === sorted[j].modelKey) continue;
        const key = pairKey(sorted[i].id, sorted[j].id);
        if (!votedPairs.has(key)) pairs.push({ promptId, a: sorted[i], b: sorted[j], key });
      }
    }
    if (pairs.length) result.set(promptId, pairs);
  }
  return result;
}

export function weightedPick<T>(
  items: readonly T[],
  weight: (item: T) => number,
  random: () => number,
): T {
  if (!items.length) throw new Error("weightedPick needs at least one item");
  const weights = items.map((item) => Math.max(0, weight(item)));
  const total = weights.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
  let target = random() * total;
  for (let index = 0; index < items.length; index++) {
    target -= weights[index];
    if (target < 0) return items[index];
  }
  return items[items.length - 1];
}

export interface Duel {
  /** Opaque, encrypted; send it back to POST /api/votes. */
  token: string;
  expiresAt: number;
  prompt: { slug: string; title: string; prompt: string; kind: PromptKind; category: string };
  /** Visual prompts: the extracted code. Text prompts: the raw answer. */
  left: { output: string };
  right: { output: string };
}

export interface DuelOptions {
  kind?: PromptKind | null;
  /** Only prompts in this category (e.g. `3d`, `animation`). */
  category?: string | null;
  userId?: string | null;
  now?: number;
  random?: () => number;
}

export async function createDuel(
  db: Database,
  bucket: RecordingsBucket,
  secret: string,
  {
    kind = null,
    category = null,
    userId = null,
    now = Date.now(),
    random = Math.random,
  }: DuelOptions = {},
): Promise<Duel> {
  const [candidates, voted] = await Promise.all([
    allRows<DuelCandidate>(
      db
        .prepare(
          `SELECT r.id AS id, r.prompt_id AS promptId, r.model_key AS modelKey, r.output_key AS outputKey
           FROM runs r JOIN prompts p ON p.id = r.prompt_id
           WHERE r.active = 1 AND p.published_at IS NOT NULL
             AND (?1 IS NULL OR p.kind = ?1) AND (?2 IS NULL OR p.category = ?2)`,
        )
        .bind(kind, category),
    ),
    userId
      ? allRows<{ pair_key: string }>(
          db.prepare("SELECT pair_key FROM votes WHERE user_id = ?1").bind(userId),
        )
      : Promise.resolve([]),
  ]);

  // Active runs are unique per (prompt, model). Group in linear time,
  // then enumerate pairs only for the chosen prompt. Sampling without
  // replacement skips exhausted prompts while keeping the draw uniform.
  const groups = groupCandidates(candidates);
  const promptIds = [...groups.keys()].filter((id) => groups.get(id)!.length > 1).sort();
  if (!promptIds.length) throw notFound("No duels available yet", "no_duels");
  const seen = new Set(voted.map((row) => row.pair_key));
  let pairs: DuelPair[] = [];
  while (promptIds.length && !pairs.length) {
    const index = Math.min(promptIds.length - 1, Math.floor(random() * promptIds.length));
    const id = promptIds[index];
    promptIds[index] = promptIds[promptIds.length - 1];
    promptIds.pop();
    pairs = eligiblePairs(groups.get(id)!, seen).get(id) ?? [];
  }
  if (!pairs.length)
    throw notFound("You have voted on every available duel. Check back soon!", "all_voted");
  const promptId = pairs[0].promptId;
  const [counts, prompt] = await Promise.all([
    allRows<{ pair_key: string; votes: number }>(
      db
        .prepare("SELECT pair_key, COUNT(*) AS votes FROM votes WHERE prompt_id = ?1 GROUP BY pair_key")
        .bind(promptId),
    ),
    db
      .prepare("SELECT slug, title, prompt, kind, category FROM prompts WHERE id = ?1")
      .bind(promptId)
      .first<{ slug: string; title: string; prompt: string; kind: PromptKind; category: string }>(),
  ]);
  if (!prompt) throw notFound("No duels available yet", "no_duels");

  const votesByPair = new Map(counts.map((row) => [row.pair_key, Number(row.votes)]));
  const pair = weightedPick(
    pairs,
    (candidate) => pairWeight(votesByPair.get(candidate.key) ?? 0),
    random,
  );
  const [left, right] = random() < 0.5 ? [pair.a, pair.b] : [pair.b, pair.a];

  const expiresAt = now + DUEL_TOKEN_TTL_MS;
  const [leftOutput, rightOutput, token] = await Promise.all([
    getRunOutput(bucket, left.outputKey),
    getRunOutput(bucket, right.outputKey),
    sealDuelToken({ promptId, leftRunId: left.id, rightRunId: right.id, exp: expiresAt }, secret),
  ]);
  if (!leftOutput || !rightOutput)
    throw new HttpError(503, "storage_unavailable", "Could not load this duel");

  const output = (value: { raw: string; code: string }) =>
    prompt.kind === "visual" ? value.code : value.raw;
  return {
    token,
    expiresAt,
    prompt: {
      slug: prompt.slug,
      title: prompt.title,
      prompt: prompt.prompt,
      kind: prompt.kind,
      category: prompt.category,
    },
    left: { output: output(leftOutput) },
    right: { output: output(rightOutput) },
  };
}

export interface DuelDeps {
  db: Database;
  bucket?: RecordingsBucket | null;
  secret?: string | null;
}

/** GET /api/duel?kind=visual|text&category=3d — no login needed to view. */
export function handleDuel(
  request: Request,
  deps: DuelDeps,
  options: Pick<DuelOptions, "now" | "random"> = {},
): Promise<Response> {
  return respond(async () => {
    if (!isDuelSecretConfigured(deps.secret) || !deps.bucket)
      throw new HttpError(503, "duels_unavailable", "Duels are not configured");
    const params = new URL(request.url).searchParams;
    const kindParam = params.get("kind");
    const kind = kindParam ? parseKind(kindParam) : null;
    const categoryParam = params.get("category");
    const category = categoryParam ? parseCategory(categoryParam) : null;
    const user = await getSessionUser(request, deps.db);
    const duel = await createDuel(deps.db, deps.bucket, deps.secret, {
      ...options,
      kind,
      category,
      userId: user?.id ?? null,
    });
    return json(duel, { headers: NO_STORE });
  });
}
