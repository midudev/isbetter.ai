/**
 * Leaderboard cache: Bradley–Terry ratings per scope, recomputed lazily from
 * votes on published prompts (no cron). Scopes: 'all', a kind ('visual' /
 * 'text') or a category.
 */

import { allRows, changes, type Database } from "./db";
import { badRequest, json, respond } from "./http";
import { MIN_VOTES, computeRatings, type PairwiseWins, type RatingOptions } from "./ranking";

export const LEADERBOARD_TTL_MS = 10 * 60 * 1000;
/** How long a recompute "claim" blocks other readers from starting one. */
export const RECOMPUTE_LOCK_MS = 60 * 1000;

const SCOPE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function parseScope(value: string | null | undefined): string {
  if (!value) return "all";
  const scope = value.trim().toLowerCase();
  if (scope.length > 40 || !SCOPE_PATTERN.test(scope))
    throw badRequest("scope must be 'all', 'visual', 'text' or a category", "invalid_scope");
  return scope;
}

interface AggregateRow {
  kind: string;
  category: string;
  winner: string;
  loser: string;
  wins: number;
}

/** Pairwise win counts per scope, from one GROUP BY over published votes. */
export async function aggregatePairwise(db: Database): Promise<Map<string, PairwiseWins[]>> {
  const rows = await allRows<AggregateRow>(
    db.prepare(
      `SELECT p.kind AS kind, p.category AS category,
         v.winner_model_key AS winner, v.loser_model_key AS loser, COUNT(*) AS wins
       FROM votes v JOIN prompts p ON p.id = v.prompt_id
       WHERE p.published_at IS NOT NULL
       GROUP BY p.kind, p.category, v.winner_model_key, v.loser_model_key`,
    ),
  );
  const scopes = new Map<string, PairwiseWins[]>();
  for (const row of rows) {
    const pair = { winner: row.winner, loser: row.loser, wins: Number(row.wins) };
    for (const scope of ["all", row.kind, row.category]) {
      const list = scopes.get(scope) ?? [];
      list.push(pair);
      scopes.set(scope, list);
    }
  }
  return scopes;
}

export interface RecomputeResult {
  scopes: number;
  rows: number;
  votes: number;
}

/** Recomputes every scope and replaces the cached rows atomically. */
export async function recomputeLeaderboard(
  db: Database,
  now = Date.now(),
  options: RatingOptions = {},
): Promise<RecomputeResult> {
  const [scopes, models] = await Promise.all([
    aggregatePairwise(db),
    // Latest label/provider per model (SQLite returns the row holding the MAX).
    allRows<{ model_key: string; provider: string; label: string }>(
      db.prepare(
        "SELECT model_key, provider, label, MAX(recorded_at) AS recorded_at FROM runs GROUP BY model_key",
      ),
    ),
  ]);
  const modelInfo = new Map(models.map((row) => [row.model_key, row]));

  const rows = [...scopes].flatMap(([scope, pairs]) =>
    computeRatings(pairs, options).map((rating) => ({
      scope,
      modelKey: rating.modelKey,
      label: modelInfo.get(rating.modelKey)?.label ?? rating.modelKey,
      provider: modelInfo.get(rating.modelKey)?.provider ?? rating.modelKey.split("::")[0],
      rating: rating.rating,
      ciLow: rating.ciLow,
      ciHigh: rating.ciHigh,
      votes: rating.votes,
      wins: rating.wins,
    })),
  );
  const votes = (scopes.get("all") ?? []).reduce((sum, pair) => sum + pair.wins, 0);

  const statements = [db.prepare("DELETE FROM leaderboard")];
  if (rows.length) {
    // One statement for any number of rows (D1 caps bound parameters per query).
    statements.push(
      db
        .prepare(
          `INSERT INTO leaderboard (scope, model_key, label, provider, rating, ci_low, ci_high, votes, wins, computed_at)
           SELECT json_extract(value, '$.scope'), json_extract(value, '$.modelKey'),
             json_extract(value, '$.label'), json_extract(value, '$.provider'),
             json_extract(value, '$.rating'), json_extract(value, '$.ciLow'),
             json_extract(value, '$.ciHigh'), json_extract(value, '$.votes'),
             json_extract(value, '$.wins'), ?2
           FROM json_each(?1)`,
        )
        .bind(JSON.stringify(rows), now),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO leaderboard_meta (id, computed_at, votes, locked_until) VALUES (1, ?1, ?2, 0)
         ON CONFLICT (id) DO UPDATE SET computed_at = excluded.computed_at,
           votes = excluded.votes, locked_until = 0`,
      )
      .bind(now, votes),
  );
  await db.batch(statements);
  return { scopes: scopes.size, rows: rows.length, votes };
}

/** Atomically claims the recompute; false when another request holds it. */
export async function claimRecompute(db: Database, now = Date.now()): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO leaderboard_meta (id, computed_at, votes, locked_until) VALUES (1, NULL, 0, ?1)
       ON CONFLICT (id) DO UPDATE SET locked_until = excluded.locked_until
       WHERE leaderboard_meta.locked_until <= ?2`,
    )
    .bind(now + RECOMPUTE_LOCK_MS, now)
    .run();
  return changes(result) > 0;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

export interface FreshnessOptions {
  now?: number;
  /** `ctx.waitUntil` from the Cloudflare runtime, when available. */
  waitUntil?: WaitUntil | null;
  ratingOptions?: RatingOptions;
}

/**
 * Recomputes when the cache is missing or older than LEADERBOARD_TTL_MS.
 * Never computed: inline, so the first reader gets data. Stale: in
 * `waitUntil` when available (serving the stale rows), otherwise inline.
 */
export async function ensureLeaderboardFresh(
  db: Database,
  { now = Date.now(), waitUntil = null, ratingOptions }: FreshnessOptions = {},
): Promise<{ computedAt: number | null; refreshing: boolean }> {
  const meta = await db
    .prepare("SELECT computed_at FROM leaderboard_meta WHERE id = 1")
    .first<{ computed_at: number | null }>();
  const computedAt = meta?.computed_at ?? null;
  if (computedAt != null && now - computedAt < LEADERBOARD_TTL_MS)
    return { computedAt, refreshing: false };
  if (!(await claimRecompute(db, now))) return { computedAt, refreshing: true };

  const job = recomputeLeaderboard(db, now, ratingOptions).catch(async (error) => {
    console.error(error);
    await db
      .prepare("UPDATE leaderboard_meta SET locked_until = 0 WHERE id = 1")
      .run()
      .catch(() => {});
    return null;
  });
  if (computedAt != null && waitUntil) {
    waitUntil(job);
    return { computedAt, refreshing: true };
  }
  return { computedAt: (await job) ? now : computedAt, refreshing: false };
}

export interface LeaderboardEntry {
  /** Rank among non-provisional models; null while provisional. */
  rank: number | null;
  modelKey: string;
  label: string;
  provider: string;
  rating: number;
  ci: { low: number; high: number };
  votes: number;
  wins: number;
  /** 0–1. */
  winRate: number;
  provisional: boolean;
  /** Averages over the model's active runs on published prompts in this scope. */
  objective: {
    runs: number;
    avgCost: number | null;
    avgTokensPerSec: number | null;
    avgTtftMs: number | null;
    avgDurationMs: number | null;
  };
}

export interface Leaderboard {
  scope: string;
  computedAt: number | null;
  refreshing: boolean;
  minVotes: number;
  totalVotes: number;
  rows: LeaderboardEntry[];
}

interface LeaderboardRow {
  model_key: string;
  label: string;
  provider: string;
  rating: number;
  ci_low: number;
  ci_high: number;
  votes: number;
  wins: number;
}

interface ObjectiveRow {
  model_key: string;
  runs: number;
  avg_cost: number | null;
  avg_tps: number | null;
  avg_ttft_ms: number | null;
  avg_duration_ms: number | null;
}

const round = (value: number | null, digits: number) =>
  value == null ? null : Math.round(value * 10 ** digits) / 10 ** digits;

export async function readLeaderboard(
  db: Database,
  scope: string,
  options: FreshnessOptions & { compact?: boolean } = {},
): Promise<Leaderboard> {
  const freshness = await ensureLeaderboardFresh(db, options);
  const [rows, objectives] = await Promise.all([
    allRows<LeaderboardRow>(
      db
        .prepare(
          `SELECT model_key, label, provider, rating, ci_low, ci_high, votes, wins
           FROM leaderboard WHERE scope = ?1 ORDER BY rating DESC, model_key`,
        )
        .bind(scope),
    ),
    options.compact ? [] : allRows<ObjectiveRow>(
      db
        .prepare(
          `SELECT r.model_key, COUNT(*) AS runs,
             AVG(CASE WHEN r.cost_known = 1 THEN r.cost END) AS avg_cost,
             AVG(CASE WHEN r.gen_ms > 0 THEN r.completion_tokens * 1000.0 / r.gen_ms END) AS avg_tps,
             AVG(r.ttft_ms) AS avg_ttft_ms,
             AVG(r.duration_ms) AS avg_duration_ms
           FROM runs r JOIN prompts p ON p.id = r.prompt_id
           WHERE r.active = 1 AND p.published_at IS NOT NULL
             AND (?1 = 'all' OR p.kind = ?1 OR p.category = ?1)
           GROUP BY r.model_key`,
        )
        .bind(scope),
    ),
  ]);
  const objectiveByModel = new Map(objectives.map((row) => [row.model_key, row]));

  const entries = rows.map((row): LeaderboardEntry => {
    const objective = objectiveByModel.get(row.model_key);
    const votes = Number(row.votes);
    const wins = Number(row.wins);
    return {
      rank: null,
      modelKey: row.model_key,
      label: row.label,
      provider: row.provider,
      rating: round(row.rating, 1)!,
      ci: { low: round(row.ci_low, 1)!, high: round(row.ci_high, 1)! },
      votes,
      wins,
      winRate: votes ? round(wins / votes, 4)! : 0,
      provisional: votes < MIN_VOTES,
      objective: {
        runs: Number(objective?.runs ?? 0),
        avgCost: objective?.avg_cost ?? null,
        avgTokensPerSec: round(objective?.avg_tps ?? null, 1),
        avgTtftMs: round(objective?.avg_ttft_ms ?? null, 0),
        avgDurationMs: round(objective?.avg_duration_ms ?? null, 0),
      },
    };
  });

  // Ranked models first (by rating), provisional ones after, unranked.
  const ranked = entries.filter((entry) => !entry.provisional);
  ranked.forEach((entry, position) => (entry.rank = position + 1));
  return {
    scope,
    computedAt: freshness.computedAt,
    refreshing: freshness.refreshing,
    minVotes: MIN_VOTES,
    totalVotes: entries.reduce((sum, entry) => sum + entry.wins, 0),
    rows: [...ranked, ...entries.filter((entry) => entry.provisional)],
  };
}

export interface LeaderboardDeps {
  db: Database;
  waitUntil?: WaitUntil | null;
}

/** GET /api/leaderboard?scope=all */
export function handleLeaderboard(
  request: Request,
  deps: LeaderboardDeps,
  now = Date.now(),
): Promise<Response> {
  return respond(async () => {
    const scope = parseScope(new URL(request.url).searchParams.get("scope"));
    const board = await readLeaderboard(deps.db, scope, { now, waitUntil: deps.waitUntil });
    return json(board, {
      headers: { "cache-control": "public, max-age=60, stale-while-revalidate=300" },
    });
  });
}
