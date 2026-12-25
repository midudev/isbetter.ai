import { beforeEach, describe, expect, it, vi } from "bun:test";
import { type RunMeta } from "./catalog";
import {
  LEADERBOARD_TTL_MS,
  RECOMPUTE_LOCK_MS,
  aggregatePairwise,
  claimRecompute,
  ensureLeaderboardFresh,
  handleLeaderboard,
  parseScope,
  readLeaderboard,
  recomputeLeaderboard,
  type Leaderboard,
} from "./leaderboard";
import { MIN_VOTES } from "./ranking";
import { createMemoryD1, MemoryR2, type MemoryD1 } from "./testing/fakes";
import { seedPrompt, seedRun } from "./testing/fixtures";

let db: MemoryD1;
let bucket: MemoryR2;
let userCount = 0;

beforeEach(async () => {
  db = await createMemoryD1();
  bucket = new MemoryR2();
  userCount = 0;
});

/** Inserts `count` votes (one per synthetic user) where `winner` beat `loser`. */
function addVotes(winner: RunMeta, loser: RunMeta, count: number) {
  for (let index = 0; index < count; index++) {
    const userId = `user-${++userCount}`;
    db.query("INSERT INTO users (id, email, created_at) VALUES (?1, ?2, 1)", userId, `${userId}@x.co`);
    db.query(
      `INSERT INTO votes (id, user_id, prompt_id, left_run_id, right_run_id, winner_run_id,
         loser_run_id, winner_model_key, loser_model_key, pair_key, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?4, ?5, ?6, ?7, ?8, 1)`,
      crypto.randomUUID(),
      userId,
      winner.promptId,
      winner.id,
      loser.id,
      winner.modelKey,
      loser.modelKey,
      [winner.id, loser.id].sort().join("|"),
    );
  }
}

async function seedArena() {
  await seedPrompt(db, "snake", { kind: "visual", category: "game" });
  await seedPrompt(db, "haiku", { kind: "text", category: "classic" });
  await seedPrompt(db, "draft", { kind: "visual", category: "game", published: false });
  const snake = {
    gpt: await seedRun(db, bucket, "snake", "openai", "gpt", {
      label: "GPT",
      cost: 0.02,
      completionTokens: 1_000,
      genMs: 10_000,
      ttftMs: 300,
    }),
    claude: await seedRun(db, bucket, "snake", "anthropic", "claude", {
      label: "Claude",
      cost: 0.04,
      completionTokens: 1_000,
      genMs: 5_000,
      ttftMs: 700,
    }),
    tiny: await seedRun(db, bucket, "snake", "local", "tiny", { label: "Tiny", costKnown: false }),
  };
  const haiku = {
    gpt: await seedRun(db, bucket, "haiku", "openai", "gpt", { label: "GPT", raw: "a" }),
    claude: await seedRun(db, bucket, "haiku", "anthropic", "claude", { label: "Claude", raw: "b" }),
  };
  const draft = {
    gpt: await seedRun(db, bucket, "draft", "openai", "gpt"),
    claude: await seedRun(db, bucket, "draft", "anthropic", "claude"),
  };
  addVotes(snake.claude, snake.gpt, 30);
  addVotes(snake.gpt, snake.claude, 10);
  addVotes(snake.gpt, snake.tiny, 3);
  addVotes(haiku.gpt, haiku.claude, 20);
  addVotes(haiku.claude, haiku.gpt, 5);
  addVotes(draft.gpt, draft.claude, 50); // ignored: unpublished
  return { snake, haiku };
}

const board = (response: Response) => response.json() as Promise<Leaderboard>;

describe("parseScope", () => {
  it("defaults to all and validates the format", () => {
    expect(parseScope(null)).toBe("all");
    expect(parseScope("Visual")).toBe("visual");
    expect(parseScope("3d")).toBe("3d");
    expect(() => parseScope("drop table")).toThrow();
  });
});

describe("aggregation", () => {
  it("groups published votes per scope", async () => {
    await seedArena();
    const scopes = await aggregatePairwise(db);
    expect([...scopes.keys()].sort()).toEqual(["all", "classic", "game", "text", "visual"]);
    const total = (scope: string) =>
      scopes.get(scope)!.reduce((sum, pair) => sum + pair.wins, 0);
    expect(total("all")).toBe(68);
    expect(total("visual")).toBe(43);
    expect(total("game")).toBe(43);
    expect(total("text")).toBe(25);
  });
});

describe("recomputeLeaderboard", () => {
  it("persists ratings for every scope", async () => {
    await seedArena();
    const result = await recomputeLeaderboard(db, 9_000);
    expect(result).toMatchObject({ scopes: 5, votes: 68 });

    const rows = db.query<{ scope: string; model_key: string; label: string; votes: number; wins: number; computed_at: number }>(
      "SELECT scope, model_key, label, votes, wins, computed_at FROM leaderboard WHERE scope = 'visual' ORDER BY rating DESC",
    );
    expect(rows.map((row) => row.model_key)).toEqual(["anthropic::claude", "openai::gpt", "local::tiny"]);
    expect(rows[0]).toMatchObject({ label: "Claude", votes: 40, wins: 30, computed_at: 9_000 });
    expect(db.query("SELECT computed_at, votes, locked_until FROM leaderboard_meta")).toEqual([
      { computed_at: 9_000, votes: 68, locked_until: 0 },
    ]);

    // A second run replaces, never duplicates.
    await recomputeLeaderboard(db, 10_000);
    expect(db.query("SELECT COUNT(*) AS n FROM leaderboard WHERE scope = 'visual'")).toEqual([{ n: 3 }]);
  });
});

describe("readLeaderboard", () => {
  it("returns ranks, intervals, win rates, provisional flags and objective averages", async () => {
    await seedArena();
    const now = Date.now();
    const result = await readLeaderboard(db, "visual", { now });

    expect(result).toMatchObject({ scope: "visual", computedAt: now, minVotes: MIN_VOTES, totalVotes: 43 });
    expect(result.rows.map((row) => [row.modelKey, row.rank, row.provisional])).toEqual([
      ["anthropic::claude", 1, false],
      ["openai::gpt", 2, false],
      ["local::tiny", null, true],
    ]);
    const [claude, gpt] = result.rows;
    expect(claude.rating).toBeGreaterThan(gpt.rating);
    expect(claude.ci.low).toBeLessThanOrEqual(claude.rating);
    expect(claude.ci.high).toBeGreaterThanOrEqual(claude.rating);
    expect(claude.winRate).toBe(0.75);
    expect(claude.objective).toEqual({
      runs: 1,
      avgCost: 0.04,
      avgTokensPerSec: 200,
      avgTtftMs: 700,
      avgDurationMs: 6_400,
    });
    expect(gpt.objective.avgTokensPerSec).toBe(100);
    expect(result.rows[2].objective.avgCost).toBeNull();

    const all = await readLeaderboard(db, "all", { now });
    const gptAll = all.rows.find((row) => row.modelKey === "openai::gpt")!;
    expect(gptAll.votes).toBe(68);
    expect(gptAll.objective.runs).toBe(2);
    expect((await readLeaderboard(db, "unknown-category", { now })).rows).toEqual([]);
  });

  it("recomputes inline the first time, then only when stale (in waitUntil)", async () => {
    const { snake } = await seedArena();
    const t0 = Date.now();
    const waitUntil = vi.fn();

    await readLeaderboard(db, "all", { now: t0, waitUntil });
    expect(waitUntil).not.toHaveBeenCalled();
    const firstRows = db.log.filter((query) => query.startsWith("DELETE FROM leaderboard")).length;
    expect(firstRows).toBe(1);

    // Fresh: no recompute.
    await readLeaderboard(db, "all", { now: t0 + LEADERBOARD_TTL_MS - 1, waitUntil });
    expect(waitUntil).not.toHaveBeenCalled();

    // Stale: stale rows are served, the refresh goes to waitUntil.
    addVotes(snake.tiny, snake.gpt, 40);
    const stale = await readLeaderboard(db, "visual", { now: t0 + LEADERBOARD_TTL_MS + 1, waitUntil });
    expect(stale.computedAt).toBe(t0);
    expect(stale.refreshing).toBe(true);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0][0];

    const refreshed = await readLeaderboard(db, "visual", { now: t0 + LEADERBOARD_TTL_MS + 2 });
    expect(refreshed.computedAt).toBe(t0 + LEADERBOARD_TTL_MS + 1);
    expect(refreshed.rows.find((row) => row.modelKey === "local::tiny")!.provisional).toBe(false);
  });

  it("recomputes inline when stale and no waitUntil is available", async () => {
    await seedArena();
    await readLeaderboard(db, "all", { now: 1_000 });
    const result = await readLeaderboard(db, "all", { now: 1_000 + LEADERBOARD_TTL_MS + 1 });
    expect(result.computedAt).toBe(1_000 + LEADERBOARD_TTL_MS + 1);
    expect(result.refreshing).toBe(false);
  });

  it("lets only one reader claim a recompute at a time", async () => {
    expect(await claimRecompute(db, 1_000)).toBe(true);
    expect(await claimRecompute(db, 1_001)).toBe(false);
    expect(await claimRecompute(db, 1_000 + RECOMPUTE_LOCK_MS)).toBe(true);

    // A reader that loses the claim serves whatever exists.
    expect(await claimRecompute(db, 500_000)).toBe(true);
    expect(await ensureLeaderboardFresh(db, { now: 500_001 })).toEqual({
      computedAt: null,
      refreshing: true,
    });
  });

  it("releases the claim when a recompute fails", async () => {
    await seedArena();
    db.failWhen = (query) => query.startsWith("DELETE FROM leaderboard");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await readLeaderboard(db, "all", { now: 1_000 });
    expect(result.rows).toEqual([]);
    expect(db.query("SELECT locked_until FROM leaderboard_meta")).toEqual([{ locked_until: 0 }]);

    db.failWhen = null;
    expect((await readLeaderboard(db, "all", { now: 2_000 })).rows.length).toBeGreaterThan(0);
    vi.restoreAllMocks();
  });
});

describe("GET /api/leaderboard", () => {
  it("serves the requested scope", async () => {
    await seedArena();
    const response = await handleLeaderboard(
      new Request("https://isbetter.test/api/leaderboard?scope=text"),
      { db },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=60");
    const body = await board(response);
    expect(body.scope).toBe("text");
    expect(body.rows.map((row) => row.modelKey)).toEqual(["openai::gpt", "anthropic::claude"]);
    expect(body.rows[0]).toMatchObject({ label: "GPT", provider: "openai", rank: 1 });

    const invalid = await handleLeaderboard(
      new Request("https://isbetter.test/api/leaderboard?scope=%3Cscript%3E"),
      { db },
    );
    expect(invalid.status).toBe(400);
  });
});
