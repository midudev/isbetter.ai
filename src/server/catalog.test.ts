import { beforeEach, describe, expect, it } from "bun:test";
import {
  getPublishedPromptDetail,
  handleGetPrompt,
  handleListPrompts,
  handleRunOutput,
  listPublishedPrompts,
  parsePromptInput,
  parseRunInput,
  readRunOutput,
  recordRun,
  setPromptPublished,
  upsertPrompt,
} from "./catalog";
import { MAX_METRIC_SAMPLES } from "../scripts/metrics";
import { HttpError } from "./http";
import { createMemoryD1, MemoryR2, type MemoryD1 } from "./testing/fakes";
import { runBody, seedPrompt, seedRun } from "./testing/fixtures";

let db: MemoryD1;
let bucket: MemoryR2;

beforeEach(async () => {
  db = await createMemoryD1();
  bucket = new MemoryR2();
});

const promptBody = (overrides: Record<string, unknown> = {}) => ({
  slug: "snake-game",
  title: "Snake",
  prompt: "Build a snake game",
  kind: "visual",
  category: "game",
  ...overrides,
});

describe("prompt validation", () => {
  it("normalizes a valid prompt", () => {
    expect(parsePromptInput(promptBody({ system: "  ", category: "3D" }))).toEqual({
      slug: "snake-game",
      title: "Snake",
      prompt: "Build a snake game",
      system: null,
      kind: "visual",
      category: "3d",
    });
  });

  it.each([
    [{ slug: "Snake Game" }],
    [{ slug: "" }],
    [{ title: "" }],
    [{ prompt: 42 }],
    [{ kind: "image" }],
    [{ category: "all" }],
    [{ category: "visual" }],
    [{ category: "no spaces" }],
  ])("rejects %j", (override) => {
    expect(() => parsePromptInput(promptBody(override))).toThrow(HttpError);
  });
});

describe("prompts", () => {
  it("creates, updates by slug and publishes", async () => {
    const created = await upsertPrompt(db, parsePromptInput(promptBody()), 100);
    expect(created.created).toBe(true);
    expect(created.prompt.publishedAt).toBeNull();

    const updated = await upsertPrompt(
      db,
      parsePromptInput(promptBody({ title: "Snake v2", system: "Be concise" })),
      200,
    );
    expect(updated.created).toBe(false);
    expect(updated.prompt).toMatchObject({
      id: created.prompt.id,
      title: "Snake v2",
      system: "Be concise",
      createdAt: 100,
    });

    expect((await setPromptPublished(db, "snake-game", true, 300)).publishedAt).toBe(300);
    // Re-publishing keeps the original date; unpublishing clears it.
    expect((await setPromptPublished(db, "snake-game", true, 400)).publishedAt).toBe(300);
    expect((await setPromptPublished(db, "snake-game", false, 500)).publishedAt).toBeNull();
    await expect(setPromptPublished(db, "missing", true)).rejects.toMatchObject({ status: 404 });
  });

  it("lists only published prompts, filtered, with models and stats", async () => {
    await seedPrompt(db, "snake", { kind: "visual", category: "game" });
    await seedPrompt(db, "haiku", { kind: "text", category: "classic" });
    await seedPrompt(db, "draft", { published: false });
    await seedRun(db, bucket, "snake", "openai", "gpt-a", { cost: 0.02, durationMs: 1_000 });
    await seedRun(db, bucket, "snake", "anthropic", "claude-b", {
      cost: 99,
      costKnown: false,
      durationMs: 3_000,
    });
    await seedRun(db, bucket, "haiku", "openai", "gpt-a");
    await seedRun(db, bucket, "draft", "openai", "gpt-a");

    const all = await listPublishedPrompts(db);
    expect(all.map((prompt) => prompt.slug).sort()).toEqual(["haiku", "snake"]);

    const [snake] = await listPublishedPrompts(db, { kind: "visual" });
    expect(snake.slug).toBe("snake");
    expect(snake.models.map((model) => model.modelKey).sort()).toEqual([
      "anthropic::claude-b",
      "openai::gpt-a",
    ]);
    expect(snake.stats).toEqual({ runs: 2, votes: 0, avgDurationMs: 2_000, avgCost: 0.02 });
    expect(snake).not.toHaveProperty("system");

    expect(await listPublishedPrompts(db, { category: "classic" })).toHaveLength(1);
    expect(await listPublishedPrompts(db, { kind: "text", category: "game" })).toHaveLength(0);
  });

  it("bounds home showcases in one query while preserving the full catalog", async () => {
    for (let i = 1; i <= 7; i++) {
      await seedPrompt(db, `general-${i}`, { category: i % 2 ? "landing" : "game", now: i });
      await seedPrompt(db, `text-${i}`, { kind: "text", category: "classic", now: i });
      await seedPrompt(db, `scene-${i}`, { category: "3d", now: i });
      await seedPrompt(db, `anim-${i}`, { category: "animation", now: i });
    }
    await seedPrompt(db, "hidden", { published: false });
    db.log.length = 0;
    const home = await listPublishedPrompts(db, { home: true });
    expect(db.log).toHaveLength(1);
    expect(home).toHaveLength(14);
    expect(home.filter((p) => p.kind === "text")).toHaveLength(5);
    expect(home.filter((p) => p.slug.startsWith("general")).map((p) => p.slug))
      .toEqual(["general-7", "general-6", "general-5"]);
    expect(home[0].models).toEqual([]);
    expect(await listPublishedPrompts(db)).toHaveLength(28);
  });

  it("serves a published prompt with its active runs and a metrics summary", async () => {
    await seedPrompt(db, "snake");
    const fast = await seedRun(db, bucket, "snake", "groq", "fast", {
      durationMs: 1_000,
      ttftMs: 50,
      genMs: 900,
      completionTokens: 900,
      cost: 0.5,
    });
    const cheap = await seedRun(db, bucket, "snake", "openai", "cheap", {
      durationMs: 9_000,
      ttftMs: 900,
      genMs: 8_000,
      completionTokens: 800,
      cost: 0.001,
    });

    const detail = await getPublishedPromptDetail(db, "snake");
    expect(detail.prompt.slug).toBe("snake");
    expect(detail.runs.map((run) => run.id).sort()).toEqual([fast.id, cheap.id].sort());
    const fastRun = detail.runs.find((run) => run.id === fast.id)!;
    expect(fastRun.tokensPerSec).toBe(1_000);
    expect(fastRun.outputUrl).toBe(`/api/runs/${fast.id}/output`);
    expect(detail.summary).toEqual({
      runs: 2,
      votes: 0,
      fastest: fast.id,
      quickestFirstToken: fast.id,
      highestThroughput: fast.id,
      cheapest: cheap.id,
    });

    await seedPrompt(db, "secret", { published: false });
    await expect(getPublishedPromptDetail(db, "secret")).rejects.toMatchObject({ status: 404 });
  });
});

describe("runs", () => {
  it("validates input with the shared battle rules", () => {
    const parsed = parseRunInput(runBody("snake", "OpenAI", "gpt-a", { durationMs: 12.6 }));
    expect(parsed).toMatchObject({
      promptSlug: "snake",
      provider: "openai",
      modelId: "gpt-a",
      modelKey: "openai::gpt-a",
      durationMs: 13,
    });
    // An arena result (model id as `id`) is accepted as-is.
    const { modelId: _modelId, ...arenaResult } = runBody("snake", "openai", "gpt-a");
    expect(parseRunInput({ ...arenaResult, id: "gpt-a" }).modelKey).toBe("openai::gpt-a");

    expect(() => parseRunInput(runBody("snake", "openai", "gpt-a", { raw: 1 }))).toThrow(
      "run.raw must be a string",
    );
    expect(() => parseRunInput(runBody("snake", "open ai", "gpt-a"))).toThrow(HttpError);
    expect(() => parseRunInput(runBody("snake", "openai", "  "))).toThrow(HttpError);
    expect(() => parseRunInput(runBody("Bad Slug", "openai", "gpt-a"))).toThrow(HttpError);
  });

  it("writes R2 first, then D1, and downsamples metrics", async () => {
    await seedPrompt(db, "snake", { published: false });
    const metrics = Array.from({ length: 200 }, (_, index) => ({
      tMs: index * 10,
      completionTokens: index,
      cost: index / 1e5,
      costKnown: true,
      estimated: false,
    }));
    const { run, replaced } = await recordRun(
      db,
      bucket,
      parseRunInput(runBody("snake", "openai", "gpt-a", { metrics })),
      5_000,
    );

    expect(replaced).toBe(0);
    expect(run).toMatchObject({ modelKey: "openai::gpt-a", recordedAt: 5_000, active: true });
    const stored = bucket.objects.get(`runs/${run.id}.json`)!;
    expect(stored.contentType).toContain("application/json");
    const payload = JSON.parse(stored.body);
    expect(Object.keys(payload).sort()).toEqual(["code", "metrics", "raw", "schemaVersion"]);
    expect(payload.schemaVersion).toBe(1);
    expect(payload.metrics).toHaveLength(MAX_METRIC_SAMPLES);
    expect(run.outputBytes).toBe(new TextEncoder().encode(stored.body).byteLength);
    expect(db.query("SELECT output_key FROM runs")).toEqual([{ output_key: `runs/${run.id}.json` }]);
  });

  it("re-recording deactivates the previous run and keeps its votes", async () => {
    await seedPrompt(db, "snake");
    const first = await seedRun(db, bucket, "snake", "openai", "gpt-a");
    const other = await seedRun(db, bucket, "snake", "anthropic", "claude-b");
    db.query("INSERT INTO users (id, email, created_at) VALUES ('u1', 'u1@example.com', 1)");
    db.query(
      `INSERT INTO votes (id, user_id, prompt_id, left_run_id, right_run_id, winner_run_id,
         loser_run_id, winner_model_key, loser_model_key, pair_key, created_at)
       VALUES ('v1', 'u1', ?1, ?2, ?3, ?2, ?3, 'openai::gpt-a', 'anthropic::claude-b', 'k', 1)`,
      first.promptId,
      first.id,
      other.id,
    );

    const { run: second, replaced } = await recordRun(
      db,
      bucket,
      parseRunInput(runBody("snake", "openai", "gpt-a")),
    );
    expect(replaced).toBe(1);
    expect(db.query("SELECT id, active FROM runs WHERE model_key = 'openai::gpt-a' ORDER BY active")).toEqual([
      { id: first.id, active: 0 },
      { id: second.id, active: 1 },
    ]);
    expect(db.query("SELECT COUNT(*) AS n FROM votes")).toEqual([{ n: 1 }]);
    expect((await getPublishedPromptDetail(db, "snake")).runs).toHaveLength(2);
  });

  it("requires code for visual prompts and a raw answer for text prompts", async () => {
    await seedPrompt(db, "snake", { kind: "visual" });
    await seedPrompt(db, "haiku", { kind: "text", category: "classic" });
    await expect(
      recordRun(db, bucket, parseRunInput(runBody("snake", "openai", "gpt-a", { code: "" }))),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      recordRun(db, bucket, parseRunInput(runBody("haiku", "openai", "gpt-a", { raw: " " }))),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      recordRun(db, bucket, parseRunInput(runBody("missing", "openai", "gpt-a"))),
    ).rejects.toMatchObject({ status: 404 });
    expect(bucket.objects.size).toBe(0);
  });

  it("does not touch D1 when R2 fails, and cleans R2 when D1 fails", async () => {
    await seedPrompt(db, "snake");
    bucket.failPuts = true;
    await expect(
      recordRun(db, bucket, parseRunInput(runBody("snake", "openai", "gpt-a"))),
    ).rejects.toMatchObject({ status: 503 });
    expect(db.query("SELECT COUNT(*) AS n FROM runs")).toEqual([{ n: 0 }]);

    bucket.failPuts = false;
    db.failWhen = (query) => query.startsWith("INSERT INTO runs");
    await expect(
      recordRun(db, bucket, parseRunInput(runBody("snake", "openai", "gpt-a"))),
    ).rejects.toThrow();
    expect(bucket.objects.size).toBe(0);
    expect(db.query("SELECT COUNT(*) AS n FROM runs")).toEqual([{ n: 0 }]);
  });

  it("reads run output only for published prompts", async () => {
    await seedPrompt(db, "snake");
    await seedPrompt(db, "draft", { published: false });
    const run = await seedRun(db, bucket, "snake", "openai", "gpt-a");
    const hidden = await seedRun(db, bucket, "draft", "openai", "gpt-a");

    const output = await readRunOutput(db, bucket, run.id);
    expect(output).toMatchObject({ id: run.id, code: "<p>gpt-a</p>" });
    expect(output.metrics).toHaveLength(2);
    await expect(readRunOutput(db, bucket, hidden.id)).rejects.toMatchObject({ status: 404 });
    await expect(readRunOutput(db, bucket, "../etc/passwd")).rejects.toMatchObject({ status: 404 });
  });
});

describe("catalog handlers", () => {
  it("serves prompts, prompt detail and immutable run output", async () => {
    await seedPrompt(db, "snake");
    const run = await seedRun(db, bucket, "snake", "openai", "gpt-a");

    const list = await handleListPrompts(new Request("https://isbetter.test/api/prompts?kind=visual"), db);
    expect(list.status).toBe(200);
    expect(list.headers.get("content-type")).toContain("application/json");
    expect(((await list.json()) as { prompts: unknown[] }).prompts).toHaveLength(1);

    const invalid = await handleListPrompts(new Request("https://isbetter.test/api/prompts?kind=x"), db);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_request" });

    expect((await handleGetPrompt("snake", db)).status).toBe(200);
    expect((await handleGetPrompt("nope", db)).status).toBe(404);
    expect((await handleGetPrompt("../x", db)).status).toBe(404);

    const preview = await handleRunOutput(run.id, db, bucket, true);
    expect(preview.headers.get("content-type")).toContain("text/plain");
    expect(preview.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await preview.text()).toBe("<p>gpt-a</p>");

    const output = await handleRunOutput(run.id, db, bucket);
    expect(output.status).toBe(200);
    expect(output.headers.get("cache-control")).toContain("immutable");
    expect(Object.keys((await output.json()) as object).sort()).toEqual([
      "code",
      "id",
      "metrics",
      "raw",
    ]);
    expect((await handleRunOutput(run.id, db, null)).status).toBe(503);
  });

  it("maps unexpected D1 failures to 503", async () => {
    db.failWhen = () => true;
    const response = await handleListPrompts(new Request("https://isbetter.test/api/prompts"), db);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "unavailable" });
  });
});
