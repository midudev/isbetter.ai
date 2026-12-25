import { beforeEach, describe, expect, it } from "bun:test";
import { openDuelToken } from "./duel-token";
import {
  createDuel,
  eligiblePairs,
  handleDuel,
  pairKey,
  pairWeight,
  weightedPick,
  type DuelCandidate,
} from "./duels";
import { mulberry32 } from "./ranking";
import { createMemoryD1, MemoryR2, type MemoryD1 } from "./testing/fakes";
import { DUEL_SECRET, seedPrompt, seedRun, seedUser } from "./testing/fixtures";

let db: MemoryD1;
let bucket: MemoryR2;

beforeEach(async () => {
  db = await createMemoryD1();
  bucket = new MemoryR2();
});

const candidate = (id: string, promptId: string, modelKey = id): DuelCandidate => ({
  id,
  promptId,
  modelKey,
  outputKey: `runs/${id}.json`,
});

function insertVote(userId: string, promptId: string, a: string, b: string) {
  db.query(
    `INSERT INTO votes (id, user_id, prompt_id, left_run_id, right_run_id, winner_run_id,
       loser_run_id, winner_model_key, loser_model_key, pair_key, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?4, ?5, 'w', 'l', ?6, 1)`,
    crypto.randomUUID(),
    userId,
    promptId,
    a,
    b,
    pairKey(a, b),
  );
}

describe("pair selection", () => {
  it("builds every unvoted pair per prompt", () => {
    const pairs = eligiblePairs(
      [
        candidate("a", "p1"),
        candidate("b", "p1"),
        candidate("c", "p1"),
        candidate("d", "p2"),
      ],
      new Set([pairKey("c", "a")]),
    );
    expect([...pairs.keys()]).toEqual(["p1"]);
    expect(pairs.get("p1")!.map((pair) => pair.key)).toEqual(["a|b", "b|c"]);
  });

  it("never pairs a model with itself", () => {
    const pairs = eligiblePairs([candidate("a", "p1", "m"), candidate("b", "p1", "m")]);
    expect(pairs.size).toBe(0);
  });

  it("prefers pairs with fewer votes", () => {
    const random = mulberry32(3);
    const items = [
      { key: "fresh", votes: 0 },
      { key: "popular", votes: 99 },
    ];
    let fresh = 0;
    for (let index = 0; index < 2_000; index++)
      if (weightedPick(items, (item) => pairWeight(item.votes), random).key === "fresh") fresh++;
    expect(fresh / 2_000).toBeGreaterThan(0.97);
    expect(pairWeight(0)).toBe(1);
  });
});

describe("createDuel", () => {
  it("returns a blind duel: prompt + outputs, no identities", async () => {
    const prompt = await seedPrompt(db, "snake");
    const a = await seedRun(db, bucket, "snake", "openai", "gpt-a", { label: "GPT A" });
    const b = await seedRun(db, bucket, "snake", "anthropic", "claude-b", { label: "Claude B" });

    const duel = await createDuel(db, bucket, DUEL_SECRET, { now: 1_000, random: () => 0.9 });
    expect(Object.keys(duel).sort()).toEqual(["expiresAt", "left", "prompt", "right", "token"]);
    expect(duel.prompt).toEqual({
      slug: "snake",
      title: "Title snake",
      prompt: "Build snake",
      kind: "visual",
      category: "game",
    });
    expect(Object.keys(duel.left)).toEqual(["output"]);
    expect([duel.left.output, duel.right.output].sort()).toEqual([
      "<p>claude-b</p>",
      "<p>gpt-a</p>",
    ]);

    const serialized = JSON.stringify({ ...duel, left: null, right: null });
    for (const secret of [a.id, b.id, prompt.id, "openai", "anthropic", "GPT A", "Claude B", "gpt-a", "claude-b"])
      expect(serialized).not.toContain(secret);

    const opened = await openDuelToken(duel.token, DUEL_SECRET, 1_000);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.payload.promptId).toBe(prompt.id);
    expect([opened.payload.leftRunId, opened.payload.rightRunId].sort()).toEqual([a.id, b.id].sort());
    expect(opened.payload.exp).toBe(duel.expiresAt);
  });

  it("embeds the raw answer for text prompts and honours the kind filter", async () => {
    await seedPrompt(db, "haiku", { kind: "text", category: "classic" });
    await seedRun(db, bucket, "haiku", "openai", "gpt-a", { raw: "Old pond", code: "" });
    await seedRun(db, bucket, "haiku", "anthropic", "claude-b", { raw: "Frog jumps", code: "" });
    await seedPrompt(db, "snake");
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    await seedRun(db, bucket, "snake", "anthropic", "claude-b");

    for (let index = 0; index < 5; index++) {
      const duel = await createDuel(db, bucket, DUEL_SECRET, { kind: "text" });
      expect(duel.prompt.kind).toBe("text");
      expect([duel.left.output, duel.right.output].sort()).toEqual(["Frog jumps", "Old pond"]);
    }
  });

  it("honours the category filter", async () => {
    await seedPrompt(db, "solar", { kind: "visual", category: "3d" });
    await seedRun(db, bucket, "solar", "openai", "gpt-a");
    await seedRun(db, bucket, "solar", "anthropic", "claude-b");
    await seedPrompt(db, "snake");
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    await seedRun(db, bucket, "snake", "anthropic", "claude-b");

    for (let index = 0; index < 5; index++) {
      const duel = await createDuel(db, bucket, DUEL_SECRET, { category: "3d" });
      expect(duel.prompt.category).toBe("3d");
    }
    await expect(createDuel(db, bucket, DUEL_SECRET, { category: "animation" })).rejects.toMatchObject({
      code: "no_duels",
    });
  });

  it("randomizes left and right", async () => {
    await seedPrompt(db, "snake");
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    await seedRun(db, bucket, "snake", "anthropic", "claude-b");

    const low = await createDuel(db, bucket, DUEL_SECRET, { random: () => 0.1 });
    const high = await createDuel(db, bucket, DUEL_SECRET, { random: () => 0.9 });
    expect(low.left.output).toBe(high.right.output);
    expect(low.right.output).toBe(high.left.output);
  });

  it("skips drafts, prompts with fewer than two runs and superseded runs", async () => {
    await seedPrompt(db, "draft", { published: false });
    await seedRun(db, bucket, "draft", "openai", "gpt-a");
    await seedRun(db, bucket, "draft", "anthropic", "claude-b");
    await seedPrompt(db, "lonely");
    await seedRun(db, bucket, "lonely", "openai", "gpt-a");
    await seedRun(db, bucket, "lonely", "openai", "gpt-a");

    await expect(createDuel(db, bucket, DUEL_SECRET)).rejects.toMatchObject({
      status: 404,
      code: "no_duels",
    });
  });

  it("avoids pairs the user already voted on", async () => {
    const prompt = await seedPrompt(db, "snake");
    const a = await seedRun(db, bucket, "snake", "openai", "gpt-a");
    const b = await seedRun(db, bucket, "snake", "anthropic", "claude-b");
    const c = await seedRun(db, bucket, "snake", "google", "gemini-c");
    const { user } = await seedUser(db, "voter");
    insertVote(user.id, prompt.id, a.id, b.id);
    insertVote(user.id, prompt.id, b.id, c.id);

    for (let index = 0; index < 10; index++) {
      const duel = await createDuel(db, bucket, DUEL_SECRET, { userId: user.id });
      const opened = await openDuelToken(duel.token, DUEL_SECRET);
      expect(opened.ok && [opened.payload.leftRunId, opened.payload.rightRunId].sort()).toEqual(
        [a.id, c.id].sort(),
      );
    }

    insertVote(user.id, prompt.id, a.id, c.id);
    await expect(createDuel(db, bucket, DUEL_SECRET, { userId: user.id })).rejects.toMatchObject({
      status: 404,
      code: "all_voted",
    });
    // Anonymous visitors still get duels.
    await expect(createDuel(db, bucket, DUEL_SECRET)).resolves.toHaveProperty("token");
  });

  it("fails cleanly when an output is missing from R2", async () => {
    await seedPrompt(db, "snake");
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    await seedRun(db, bucket, "snake", "anthropic", "claude-b");
    bucket.objects.clear();
    await expect(createDuel(db, bucket, DUEL_SECRET)).rejects.toMatchObject({ status: 503 });
  });
});

describe("GET /api/duel", () => {
  it("serves a duel without caching and validates kind", async () => {
    await seedPrompt(db, "snake");
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    await seedRun(db, bucket, "snake", "anthropic", "claude-b");
    const deps = { db, bucket, secret: DUEL_SECRET };

    const response = await handleDuel(new Request("https://isbetter.test/api/duel?kind=visual"), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toHaveProperty("token");

    expect(
      (await handleDuel(new Request("https://isbetter.test/api/duel?kind=video"), deps)).status,
    ).toBe(400);
    expect(
      (await handleDuel(new Request("https://isbetter.test/api/duel?kind=text"), deps)).status,
    ).toBe(404);
  });

  it("is unavailable without a proper DUEL_SECRET or bucket", async () => {
    const request = new Request("https://isbetter.test/api/duel");
    expect((await handleDuel(request, { db, bucket, secret: "short" })).status).toBe(503);
    expect((await handleDuel(request, { db, bucket: null, secret: DUEL_SECRET })).status).toBe(503);
  });
});
