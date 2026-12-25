import { beforeEach, describe, expect, it } from "bun:test";
import { sealDuelToken } from "./duel-token";
import { createDuel } from "./duels";
import { setPromptPublished, type RunMeta } from "./catalog";
import { createMemoryD1, MemoryKV, MemoryR2, type MemoryD1 } from "./testing/fakes";
import { DUEL_SECRET, seedPrompt, seedRun, seedUser } from "./testing/fixtures";
import { VOTE_RATE_LIMIT, castVote, handleVote, type VoteReveal } from "./votes";

let db: MemoryD1;
let bucket: MemoryR2;
let a: RunMeta;
let b: RunMeta;

beforeEach(async () => {
  db = await createMemoryD1();
  bucket = new MemoryR2();
  await seedPrompt(db, "snake");
  a = await seedRun(db, bucket, "snake", "openai", "gpt-a", { label: "GPT A" });
  b = await seedRun(db, bucket, "snake", "anthropic", "claude-b", { label: "Claude B" });
});

const tokenFor = (left: RunMeta, right: RunMeta, exp = Date.now() + 60_000) =>
  sealDuelToken({ promptId: left.promptId, leftRunId: left.id, rightRunId: right.id, exp }, DUEL_SECRET);

function voteRequest(body: unknown, cookie?: string, ip = "1.2.3.4") {
  return new Request("https://isbetter.test/api/votes", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("castVote", () => {
  it("stores the vote and reveals both models with community agreement", async () => {
    const { user } = await seedUser(db, "ada");
    const reveal = await castVote(db, DUEL_SECRET, user.id, await tokenFor(a, b), "right", 5_000);

    expect(reveal).toEqual({
      choice: "right",
      winner: "right",
      left: {
        modelKey: "openai::gpt-a",
        label: "GPT A",
        provider: "openai",
        modelId: "gpt-a",
        runId: a.id,
        standing: { rank: null, rating: null },
      },
      right: {
        modelKey: "anthropic::claude-b",
        label: "Claude B",
        provider: "anthropic",
        modelId: "claude-b",
        runId: b.id,
        standing: { rank: null, rating: null },
      },
      agreement: { votes: 1, agreeing: 1, percent: 100 },
    });
    expect(
      db.query(
        "SELECT user_id, left_run_id, right_run_id, winner_run_id, loser_run_id, winner_model_key, loser_model_key, pair_key, created_at FROM votes",
      ),
    ).toEqual([
      {
        user_id: user.id,
        left_run_id: a.id,
        right_run_id: b.id,
        winner_run_id: b.id,
        loser_run_id: a.id,
        winner_model_key: "anthropic::claude-b",
        loser_model_key: "openai::gpt-a",
        pair_key: [a.id, b.id].sort().join("|"),
        created_at: 5_000,
      },
    ]);
  });

  it("computes agreement over every vote on the model pair, in either order", async () => {
    const voters = await Promise.all(["u1", "u2", "u3"].map((name) => seedUser(db, name)));
    await castVote(db, DUEL_SECRET, voters[0].user.id, await tokenFor(a, b), "left");
    await castVote(db, DUEL_SECRET, voters[1].user.id, await tokenFor(b, a), "right");
    const reveal = await castVote(db, DUEL_SECRET, voters[2].user.id, await tokenFor(a, b), "right");

    // Two picked gpt-a, one (this user) picked claude-b.
    expect(reveal.agreement).toEqual({ votes: 3, agreeing: 1, percent: 33.3 });
  });

  it("rejects a second vote on the same pair, whichever side it was shown on", async () => {
    const { user } = await seedUser(db, "ada");
    await castVote(db, DUEL_SECRET, user.id, await tokenFor(a, b), "left");
    await expect(
      castVote(db, DUEL_SECRET, user.id, await tokenFor(b, a), "left"),
    ).rejects.toMatchObject({ status: 409, code: "already_voted" });
    expect(db.query("SELECT COUNT(*) AS n FROM votes")).toEqual([{ n: 1 }]);
  });

  it("validates the token and the runs behind it", async () => {
    const { user } = await seedUser(db, "ada");
    await expect(
      castVote(db, DUEL_SECRET, user.id, "garbage", "left"),
    ).rejects.toMatchObject({ status: 400, code: "invalid_token" });
    await expect(
      castVote(db, DUEL_SECRET, user.id, await tokenFor(a, b, 1_000), "left", 2_000),
    ).rejects.toMatchObject({ status: 410, code: "duel_expired" });

    // A run from another prompt.
    await seedPrompt(db, "other");
    const foreign = await seedRun(db, bucket, "other", "google", "gemini");
    const mixed = await sealDuelToken(
      { promptId: a.promptId, leftRunId: a.id, rightRunId: foreign.id, exp: Date.now() + 60_000 },
      DUEL_SECRET,
    );
    await expect(castVote(db, DUEL_SECRET, user.id, mixed, "left")).rejects.toMatchObject({
      status: 410,
    });

    // Unpublished since the duel was served.
    const token = await tokenFor(a, b);
    await setPromptPublished(db, "snake", false);
    await expect(castVote(db, DUEL_SECRET, user.id, token, "left")).rejects.toMatchObject({
      status: 410,
    });
    expect(db.query("SELECT COUNT(*) AS n FROM votes")).toEqual([{ n: 0 }]);
  });

  it("still accepts votes on a run superseded after the duel was served", async () => {
    const { user } = await seedUser(db, "ada");
    const token = await tokenFor(a, b);
    await seedRun(db, bucket, "snake", "openai", "gpt-a");
    const reveal = await castVote(db, DUEL_SECRET, user.id, token, "left");
    expect(reveal.left.runId).toBe(a.id);
  });

  it("works end to end with a served duel", async () => {
    const { user } = await seedUser(db, "ada");
    const duel = await createDuel(db, bucket, DUEL_SECRET, { userId: user.id });
    const reveal = await castVote(db, DUEL_SECRET, user.id, duel.token, "left");
    const shownLeft = reveal.left.modelKey === "openai::gpt-a" ? "<p>gpt-a</p>" : "<p>claude-b</p>";
    expect(duel.left.output).toBe(shownLeft);
    await expect(createDuel(db, bucket, DUEL_SECRET, { userId: user.id })).rejects.toMatchObject({
      code: "all_voted",
    });
  });
});

describe("POST /api/votes", () => {
  it("requires a session", async () => {
    const response = await handleVote(voteRequest({ token: "x", choice: "left" }), {
      db,
      secret: DUEL_SECRET,
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "login_required" });
  });

  it("returns the reveal with 201 and rate-limit headers", async () => {
    const { cookie } = await seedUser(db, "ada");
    const kv = new MemoryKV();
    const response = await handleVote(
      voteRequest({ token: await tokenFor(a, b), choice: "left" }, cookie),
      { db, secret: DUEL_SECRET, kv },
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("ratelimit-limit")).toBe(String(VOTE_RATE_LIMIT.limit));
    const reveal = (await response.json()) as VoteReveal;
    expect(reveal.winner).toBe("left");
    expect(reveal.left.modelKey).toBe("openai::gpt-a");

    const again = await handleVote(
      voteRequest({ token: await tokenFor(a, b), choice: "right" }, cookie),
      { db, secret: DUEL_SECRET, kv },
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "already_voted" });
  });

  it("validates the body", async () => {
    const { cookie } = await seedUser(db, "ada");
    const deps = { db, secret: DUEL_SECRET };
    const token = await tokenFor(a, b);
    expect((await handleVote(voteRequest({ token, choice: "tie" }, cookie), deps)).status).toBe(400);
    expect((await handleVote(voteRequest({ choice: "left" }, cookie), deps)).status).toBe(400);
    expect((await handleVote(voteRequest([token], cookie), deps)).status).toBe(400);
    expect(
      (await handleVote(voteRequest({ token, choice: "left" }, cookie), { db, secret: undefined }))
        .status,
    ).toBe(503);
  });

  it("rate-limits per user and IP", async () => {
    const { cookie } = await seedUser(db, "ada");
    const kv = new MemoryKV();
    const deps = { db, secret: DUEL_SECRET, kv };
    for (let index = 0; index < VOTE_RATE_LIMIT.limit; index++) {
      const response = await handleVote(voteRequest({ token: "x", choice: "left" }, cookie), deps);
      expect(response.status).toBe(400);
    }
    const limited = await handleVote(voteRequest({ token: "x", choice: "left" }, cookie), deps);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });

    // Another IP has its own budget.
    const elsewhere = await handleVote(
      voteRequest({ token: "x", choice: "left" }, cookie, "5.6.7.8"),
      deps,
    );
    expect(elsewhere.status).toBe(400);
  });
});
