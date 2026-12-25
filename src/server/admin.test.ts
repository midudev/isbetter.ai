import { beforeEach, describe, expect, it } from "bun:test";
import {
  handleAdminGetPrompt,
  handleAdminPublishPrompt,
  handleAdminRecordRun,
  handleAdminUpsertPrompt,
  type AdminDeps,
} from "./admin";
import { createMemoryD1, MemoryR2, type MemoryD1 } from "./testing/fakes";
import { ADMIN_TOKEN, runBody, seedUser } from "./testing/fixtures";

let db: MemoryD1;
let bucket: MemoryR2;
let deps: AdminDeps;

beforeEach(async () => {
  db = await createMemoryD1();
  bucket = new MemoryR2();
  deps = { db, bucket, adminToken: ADMIN_TOKEN, adminEmails: "owner@example.com" };
});

function post(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://isbetter.test${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const prompt = {
  slug: "snake",
  title: "Snake",
  prompt: "Build a snake game",
  kind: "visual",
  category: "game",
};

describe("admin API", () => {
  it("creates, updates and publishes a prompt with the bearer token", async () => {
    const created = await handleAdminUpsertPrompt(post("/api/admin/prompts", prompt), deps);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");

    const updated = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", { ...prompt, title: "Snake 2" }),
      deps,
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ prompt: { title: "Snake 2", publishedAt: null } });

    const published = await handleAdminPublishPrompt(
      post("/api/admin/prompts/snake/publish"),
      "snake",
      deps,
      1_234,
    );
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ prompt: { publishedAt: 1_234 } });

    const unpublished = await handleAdminPublishPrompt(
      post("/api/admin/prompts/snake/publish", { published: false }),
      "snake",
      deps,
    );
    expect(await unpublished.json()).toMatchObject({ prompt: { publishedAt: null } });

    expect(
      (await handleAdminPublishPrompt(post("/api/admin/prompts/x/publish"), "nope", deps)).status,
    ).toBe(404);
  });

  it("records a run for a prompt slug", async () => {
    await handleAdminUpsertPrompt(post("/api/admin/prompts", prompt), deps);
    const response = await handleAdminRecordRun(
      post("/api/admin/runs", runBody("snake", "openai", "gpt-a")),
      deps,
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { run: { id: string; modelKey: string }; replaced: number };
    expect(body.run.modelKey).toBe("openai::gpt-a");
    expect(body.replaced).toBe(0);
    expect(bucket.objects.has(`runs/${body.run.id}.json`)).toBe(true);

    const invalid = await handleAdminRecordRun(
      post("/api/admin/runs", runBody("snake", "openai", "gpt-a", { label: 5 })),
      deps,
    );
    expect(invalid.status).toBe(400);

    expect(
      (await handleAdminRecordRun(post("/api/admin/runs", runBody("snake", "openai", "x")), {
        ...deps,
        bucket: null,
      })).status,
    ).toBe(503);
  });

  it("returns a draft prompt with its active runs", async () => {
    await handleAdminUpsertPrompt(post("/api/admin/prompts", prompt), deps);
    await handleAdminRecordRun(post("/api/admin/runs", runBody("snake", "openai", "gpt-a")), deps);
    await handleAdminRecordRun(post("/api/admin/runs", runBody("snake", "openai", "gpt-b")), deps);
    // Re-recording gpt-a deactivates the first run.
    await handleAdminRecordRun(post("/api/admin/runs", runBody("snake", "openai", "gpt-a")), deps);

    const get = (slug: string, headers: Record<string, string> = {}) =>
      handleAdminGetPrompt(
        new Request(`https://isbetter.test/api/admin/prompts/${slug}`, {
          headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...headers },
        }),
        slug,
        deps,
      );

    const response = await get("snake");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as {
      prompt: { slug: string; publishedAt: number | null };
      runs: { modelKey: string; active: boolean }[];
    };
    expect(body.prompt).toMatchObject({ slug: "snake", publishedAt: null });
    expect(body.runs.map((run) => run.modelKey).sort()).toEqual(["openai::gpt-a", "openai::gpt-b"]);
    expect(body.runs.every((run) => run.active)).toBe(true);

    expect((await get("missing")).status).toBe(404);
    expect((await get("snake", { authorization: "Bearer nope" })).status).toBe(401);
  });

  it("rejects anonymous, non-admin and wrong-token callers", async () => {
    const anonymous = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", prompt, { authorization: "" }),
      deps,
    );
    expect(anonymous.status).toBe(401);

    const wrongToken = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", prompt, { authorization: "Bearer nope" }),
      deps,
    );
    expect(wrongToken.status).toBe(401);

    const visitor = await seedUser(db, "visitor");
    const forbidden = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", prompt, { authorization: "", cookie: visitor.cookie }),
      deps,
    );
    expect(forbidden.status).toBe(403);

    const owner = await seedUser(db, "owner");
    const allowed = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", prompt, { authorization: "", cookie: owner.cookie }),
      deps,
    );
    expect(allowed.status).toBe(201);
    expect(db.query("SELECT COUNT(*) AS n FROM prompts")).toEqual([{ n: 1 }]);
  });

  it("validates content type and body", async () => {
    const wrongType = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", prompt, { "content-type": "text/plain" }),
      deps,
    );
    expect(wrongType.status).toBe(415);

    const badJson = new Request("https://isbetter.test/api/admin/prompts", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: "{nope",
    });
    expect((await handleAdminUpsertPrompt(badJson, deps)).status).toBe(400);

    const invalid = await handleAdminUpsertPrompt(
      post("/api/admin/prompts", { ...prompt, kind: "video" }),
      deps,
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_request" });
  });
});
