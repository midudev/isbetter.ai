/**
 * Curated catalog: prompts recorded by the owner and the runs (one per model)
 * recorded for each one. Metadata lives in D1, payloads in R2.
 */

import {
  SharedBattleValidationError,
  parseSharedBattleResult,
} from "../scripts/shared-battle";
import type { MetricSample } from "../scripts/metrics";
import { allRows, changes, type Database } from "./db";
import {
  HttpError,
  badRequest,
  isRecord,
  isUuid,
  json,
  notFound,
  respond,
} from "./http";
import {
  getRunOutput,
  putRunOutput,
  runOutputKey,
  toRunOutput,
  type RecordingsBucket,
} from "./recordings";

export type PromptKind = "visual" | "text";
export const PROMPT_KINDS: readonly PromptKind[] = ["visual", "text"];
/** Categories the UI knows about; any slug-like category is accepted. */
export const SUGGESTED_CATEGORIES = ["landing", "game", "3d", "svg", "animation", "classic"];
/** Leaderboard scope names a category may not take. */
export const RESERVED_SCOPES = ["all", ...PROMPT_KINDS];

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const MAX_PROMPT_BODY_BYTES = 64_000;

export interface PromptInput {
  slug: string;
  title: string;
  prompt: string;
  system: string | null;
  kind: PromptKind;
  category: string;
}

export interface Prompt extends PromptInput {
  id: string;
  createdAt: number;
  publishedAt: number | null;
}

export interface RunMeta {
  id: string;
  promptId: string;
  modelKey: string;
  provider: string;
  modelId: string;
  label: string;
  recordedAt: number;
  durationMs: number;
  ttftMs: number | null;
  genMs: number | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
  costKnown: boolean;
  usageEstimated: boolean;
  outputBytes: number;
  active: boolean;
  /** completion tokens / generation seconds, when generation time is known. */
  tokensPerSec: number | null;
}

interface PromptRow {
  id: string;
  slug: string;
  title: string;
  prompt: string;
  system: string | null;
  kind: PromptKind;
  category: string;
  created_at: number;
  published_at: number | null;
}

export interface RunRow {
  id: string;
  prompt_id: string;
  model_key: string;
  provider: string;
  model_id: string;
  label: string;
  recorded_at: number;
  duration_ms: number;
  ttft_ms: number | null;
  gen_ms: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
  cost_known: number;
  usage_estimated: number;
  output_key: string;
  output_bytes: number;
  active: number;
}

const PROMPT_COLUMNS =
  "id, slug, title, prompt, system, kind, category, created_at, published_at";
export const RUN_COLUMNS =
  "r.id, r.prompt_id, r.model_key, r.provider, r.model_id, r.label, r.recorded_at, " +
  "r.duration_ms, r.ttft_ms, r.gen_ms, r.prompt_tokens, r.completion_tokens, " +
  "r.total_tokens, r.cost, r.cost_known, r.usage_estimated, r.output_key, " +
  "r.output_bytes, r.active";

const toPrompt = (row: PromptRow): Prompt => ({
  id: row.id,
  slug: row.slug,
  title: row.title,
  prompt: row.prompt,
  system: row.system,
  kind: row.kind,
  category: row.category,
  createdAt: row.created_at,
  publishedAt: row.published_at,
});

export const tokensPerSec = (completionTokens: number, genMs: number | null) =>
  genMs && genMs > 0 ? (completionTokens * 1000) / genMs : null;

export const toRunMeta = (row: RunRow): RunMeta => ({
  id: row.id,
  promptId: row.prompt_id,
  modelKey: row.model_key,
  provider: row.provider,
  modelId: row.model_id,
  label: row.label,
  recordedAt: row.recorded_at,
  durationMs: row.duration_ms,
  ttftMs: row.ttft_ms,
  genMs: row.gen_ms,
  promptTokens: row.prompt_tokens,
  completionTokens: row.completion_tokens,
  totalTokens: row.total_tokens,
  cost: row.cost,
  costKnown: row.cost_known === 1,
  usageEstimated: row.usage_estimated === 1,
  outputBytes: row.output_bytes,
  active: row.active === 1,
  tokensPerSec: tokensPerSec(row.completion_tokens, row.gen_ms),
});

/* ------------------------------ validation ------------------------------- */

function text(value: unknown, name: string, maxLength: number, { trim = true } = {}): string {
  if (typeof value !== "string") throw badRequest(`${name} must be a string`);
  const result = trim ? value.trim() : value;
  if (!result.trim()) throw badRequest(`${name} is required`);
  if (result.length > maxLength) throw badRequest(`${name} is too long`);
  return result;
}

export function parseKind(value: unknown): PromptKind {
  if (value === "visual" || value === "text") return value;
  throw badRequest("kind must be 'visual' or 'text'");
}

export function parseCategory(value: unknown): string {
  const category = text(value, "category", 40).toLowerCase();
  if (!SLUG_PATTERN.test(category))
    throw badRequest("category must be lowercase letters, digits and dashes");
  if (RESERVED_SCOPES.includes(category))
    throw badRequest(`category cannot be '${category}'`);
  return category;
}

export function parseSlug(value: unknown): string {
  const slug = text(value, "slug", 80);
  if (!SLUG_PATTERN.test(slug))
    throw badRequest("slug must be lowercase letters, digits and dashes");
  return slug;
}

export function parsePromptInput(value: unknown): PromptInput {
  if (!isRecord(value)) throw badRequest("prompt must be an object");
  const system =
    value.system == null || (typeof value.system === "string" && !value.system.trim())
      ? null
      : text(value.system, "system", 20_000, { trim: false });
  return {
    slug: parseSlug(value.slug),
    title: text(value.title, "title", 200),
    prompt: text(value.prompt, "prompt", 20_000, { trim: false }),
    system,
    kind: parseKind(value.kind),
    category: parseCategory(value.category),
  };
}

export interface RunInput {
  promptSlug: string;
  provider: string;
  modelId: string;
  modelKey: string;
  label: string;
  raw: string;
  code: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
  costKnown: boolean;
  usageEstimated: boolean;
  durationMs: number;
  ttftMs: number | null;
  genMs: number | null;
  metrics: MetricSample[];
  recordedAt: number | null;
}

/**
 * Validates a recorded run. Accepts the same fields as a shared battle result
 * (so an arena result can be posted as-is) plus `promptSlug`; the model id may
 * come as `modelId` or `id`.
 */
export function parseRunInput(value: unknown): RunInput {
  if (!isRecord(value)) throw badRequest("run must be an object");
  const promptSlug = parseSlug(value.promptSlug);
  const modelId = value.modelId ?? value.id;

  let result;
  try {
    result = parseSharedBattleResult(
      { ...value, id: modelId, key: undefined, state: "done" },
      "run",
    );
  } catch (error) {
    if (error instanceof SharedBattleValidationError) throw badRequest(error.message);
    throw error;
  }

  const provider = result.provider.trim().toLowerCase();
  if (!PROVIDER_PATTERN.test(provider))
    throw badRequest("run.provider must be a lowercase provider id");
  const id = result.id.trim();
  if (!id) throw badRequest("run.modelId is required");
  const label = result.label.trim();
  if (!label) throw badRequest("run.label is required");

  const recordedAt =
    typeof value.recordedAt === "number" && Number.isFinite(value.recordedAt) && value.recordedAt > 0
      ? Math.round(value.recordedAt)
      : null;

  return {
    promptSlug,
    provider,
    modelId: id,
    modelKey: `${provider}::${id}`,
    label,
    raw: result.raw,
    code: result.code,
    promptTokens: Math.round(result.promptTokens),
    completionTokens: Math.round(result.completionTokens),
    totalTokens: Math.round(result.totalTokens),
    cost: result.cost,
    costKnown: result.costKnown,
    usageEstimated: result.usageEstimated,
    durationMs: Math.round(result.durationMs),
    ttftMs: result.ttftMs == null ? null : Math.round(result.ttftMs),
    genMs: result.genMs == null ? null : Math.round(result.genMs),
    metrics: result.metrics,
    recordedAt,
  };
}

/* -------------------------------- prompts -------------------------------- */

export async function findPromptBySlug(
  db: Database,
  slug: string,
  { includeDrafts = false } = {},
): Promise<Prompt | null> {
  const row = await db
    .prepare(
      `SELECT ${PROMPT_COLUMNS} FROM prompts WHERE slug = ?1` +
        (includeDrafts ? "" : " AND published_at IS NOT NULL"),
    )
    .bind(slug)
    .first<PromptRow>();
  return row ? toPrompt(row) : null;
}

/** Creates the prompt, or updates it in place when the slug already exists. */
export async function upsertPrompt(
  db: Database,
  input: PromptInput,
  now = Date.now(),
): Promise<{ prompt: Prompt; created: boolean }> {
  const id = crypto.randomUUID();
  const row = await db
    .prepare(
      `INSERT INTO prompts (id, slug, title, prompt, system, kind, category, created_at, published_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)
       ON CONFLICT(slug) DO UPDATE SET
         title = excluded.title,
         prompt = excluded.prompt,
         system = excluded.system,
         kind = excluded.kind,
         category = excluded.category
       RETURNING ${PROMPT_COLUMNS}`,
    )
    .bind(id, input.slug, input.title, input.prompt, input.system, input.kind, input.category, now)
    .first<PromptRow>();
  if (!row) throw new Error("Prompt upsert returned no row");
  return { prompt: toPrompt(row), created: row.id === id };
}

/** Publishes (keeping the first publish date) or unpublishes a prompt. */
export async function setPromptPublished(
  db: Database,
  slug: string,
  published: boolean,
  now = Date.now(),
): Promise<Prompt> {
  const row = await db
    .prepare(
      `UPDATE prompts SET published_at = ${published ? "COALESCE(published_at, ?2)" : "NULL"}
       WHERE slug = ?1 RETURNING ${PROMPT_COLUMNS}`,
    )
    .bind(...(published ? [slug, now] : [slug]))
    .first<PromptRow>();
  if (!row) throw notFound("Prompt not found", "prompt_not_found");
  return toPrompt(row);
}

export interface CatalogFilters {
  /** Limit the home page to its three showcases and five classics. */
  home?: boolean;
  kind?: PromptKind | null;
  category?: string | null;
}

export interface PromptListItem extends Omit<Prompt, "system"> {
  models: { runId: string; modelKey: string; provider: string; modelId: string; label: string }[];
  stats: {
    runs: number;
    votes: number;
    avgDurationMs: number | null;
    /** Average over runs with a known cost. */
    avgCost: number | null;
  };
}

const PUBLISHED_FILTER =
  "p.published_at IS NOT NULL AND (?1 IS NULL OR p.kind = ?1) AND (?2 IS NULL OR p.category = ?2)";

export async function listPublishedPrompts(
  db: Database,
  { kind = null, category = null, home = false }: CatalogFilters = {},
): Promise<PromptListItem[]> {
  // Select before joining runs or counting votes. Keep the public catalog unbounded.
  const source = home ? `(
    SELECT * FROM (
      SELECT p.id, p.slug, p.title, p.prompt, p.kind, p.category, p.created_at, p.published_at,
        ROW_NUMBER() OVER (
          PARTITION BY CASE WHEN kind = 'text' THEN 'text'
            WHEN category IN ('3d', 'animation') THEN category ELSE 'general' END
          ORDER BY published_at DESC, slug
        ) AS position
      FROM prompts p WHERE ${PUBLISHED_FILTER}
    ) WHERE position <= CASE WHEN kind = 'text' THEN 5 ELSE 3 END
  )` : `(SELECT * FROM prompts p WHERE ${PUBLISHED_FILTER})`;

  // One D1 round trip, including prompts with no runs. Only send fields
  // used by cards, keeping the oldest-first order of the thumbnail mosaic.
  const rows = await allRows<Omit<PromptRow, "system"> & {
    votes: number; models: string; avg_duration: number | null; avg_cost: number | null;
  }>(
    db.prepare(
      `SELECT p.id, p.slug, p.title, p.prompt, p.kind, p.category, p.created_at, p.published_at,
         (SELECT COUNT(*) FROM votes v WHERE v.prompt_id = p.id) AS votes,
         AVG(r.duration_ms) AS avg_duration,
         AVG(CASE WHEN r.cost_known = 1 THEN r.cost END) AS avg_cost,
         json_group_array(json_object(
           'runId', r.id, 'modelKey', r.model_key, 'provider', r.provider,
           'modelId', r.model_id, 'label', r.label
         ) ORDER BY r.recorded_at, r.label) FILTER (WHERE r.id IS NOT NULL) AS models
       FROM ${source} p LEFT JOIN runs r ON r.prompt_id = p.id AND r.active = 1
       GROUP BY p.id ORDER BY p.published_at DESC, p.slug`,
    ).bind(kind, category),
  );
  return rows.map((row) => {
    const models: PromptListItem["models"] = JSON.parse(row.models);
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      prompt: row.prompt,
      kind: row.kind,
      category: row.category,
      createdAt: row.created_at,
      publishedAt: row.published_at,
      models,
      stats: {
        runs: models.length,
        votes: row.votes,
        avgDurationMs: row.avg_duration,
        avgCost: row.avg_cost,
      },
    };
  });
}

export interface PromptDetail {
  prompt: Prompt;
  runs: (RunMeta & { outputUrl: string })[];
  summary: {
    runs: number;
    votes: number;
    /** Run ids of the best run for each objective metric (null when unknown). */
    fastest: string | null;
    quickestFirstToken: string | null;
    highestThroughput: string | null;
    cheapest: string | null;
  };
}

function bestRun(
  runs: RunMeta[],
  value: (run: RunMeta) => number | null,
  direction: "min" | "max",
): string | null {
  let best: { id: string; value: number } | null = null;
  for (const run of runs) {
    const current = value(run);
    if (current == null || !Number.isFinite(current)) continue;
    if (
      !best ||
      (direction === "min" ? current < best.value : current > best.value)
    )
      best = { id: run.id, value: current };
  }
  return best?.id ?? null;
}

/** Active runs of a prompt (draft or published), oldest first. */
export async function listActiveRuns(db: Database, promptId: string): Promise<RunMeta[]> {
  const rows = await allRows<RunRow>(
    db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM runs r WHERE r.prompt_id = ?1 AND r.active = 1
         ORDER BY r.recorded_at, r.label`,
      )
      .bind(promptId),
  );
  return rows.map(toRunMeta);
}

export async function getPublishedPromptDetail(
  db: Database,
  slug: string,
): Promise<PromptDetail> {
  const prompt = await findPromptBySlug(db, slug);
  if (!prompt) throw notFound("Prompt not found", "prompt_not_found");

  const [runs, votes] = await Promise.all([
    listActiveRuns(db, prompt.id),
    db
      .prepare("SELECT COUNT(*) AS votes FROM votes WHERE prompt_id = ?1")
      .bind(prompt.id)
      .first<{ votes: number }>(),
  ]);

  return {
    prompt,
    runs: runs.map((run) => ({ ...run, outputUrl: `/api/runs/${run.id}/output` })),
    summary: {
      runs: runs.length,
      votes: Number(votes?.votes ?? 0),
      fastest: bestRun(runs, (run) => run.durationMs, "min"),
      quickestFirstToken: bestRun(runs, (run) => run.ttftMs, "min"),
      highestThroughput: bestRun(runs, (run) => run.tokensPerSec, "max"),
      cheapest: bestRun(runs, (run) => (run.costKnown ? run.cost : null), "min"),
    },
  };
}

/* --------------------------------- runs ---------------------------------- */

/**
 * Stores the payload in R2 first, then the metadata in D1. Any previous active
 * run of the same model for the prompt is deactivated in the same D1 batch, so
 * votes on it are kept. If D1 fails, the orphan R2 object is removed.
 */
export async function recordRun(
  db: Database,
  bucket: RecordingsBucket,
  input: RunInput,
  now = Date.now(),
): Promise<{ run: RunMeta; replaced: number }> {
  const prompt = await findPromptBySlug(db, input.promptSlug, { includeDrafts: true });
  if (!prompt) throw notFound("Prompt not found", "prompt_not_found");
  if (prompt.kind === "visual" && !input.code.trim())
    throw badRequest("Visual prompts need a run with extracted code");
  if (prompt.kind === "text" && !input.raw.trim())
    throw badRequest("Text prompts need a run with a raw answer");

  const id = crypto.randomUUID();
  const outputKey = runOutputKey(id);
  let outputBytes: number;
  try {
    outputBytes = await putRunOutput(
      bucket,
      outputKey,
      toRunOutput(input.raw, input.code, input.metrics),
    );
  } catch (error) {
    console.error(error);
    throw new HttpError(503, "storage_unavailable", "Could not store the run output");
  }

  const row: RunRow = {
    id,
    prompt_id: prompt.id,
    model_key: input.modelKey,
    provider: input.provider,
    model_id: input.modelId,
    label: input.label,
    recorded_at: input.recordedAt ?? now,
    duration_ms: input.durationMs,
    ttft_ms: input.ttftMs,
    gen_ms: input.genMs,
    prompt_tokens: input.promptTokens,
    completion_tokens: input.completionTokens,
    total_tokens: input.totalTokens,
    cost: input.cost,
    cost_known: input.costKnown ? 1 : 0,
    usage_estimated: input.usageEstimated ? 1 : 0,
    output_key: outputKey,
    output_bytes: outputBytes,
    active: 1,
  };

  let results;
  try {
    results = await db.batch([
      db
        .prepare(
          "UPDATE runs SET active = 0 WHERE prompt_id = ?1 AND model_key = ?2 AND active = 1",
        )
        .bind(prompt.id, input.modelKey),
      db
        .prepare(
          `INSERT INTO runs (id, prompt_id, model_key, provider, model_id, label, recorded_at,
             duration_ms, ttft_ms, gen_ms, prompt_tokens, completion_tokens, total_tokens,
             cost, cost_known, usage_estimated, output_key, output_bytes, active)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, 1)`,
        )
        .bind(
          row.id,
          row.prompt_id,
          row.model_key,
          row.provider,
          row.model_id,
          row.label,
          row.recorded_at,
          row.duration_ms,
          row.ttft_ms,
          row.gen_ms,
          row.prompt_tokens,
          row.completion_tokens,
          row.total_tokens,
          row.cost,
          row.cost_known,
          row.usage_estimated,
          row.output_key,
          row.output_bytes,
        ),
    ]);
  } catch (error) {
    await bucket.delete(outputKey).catch(() => {});
    throw error;
  }

  return { run: toRunMeta(row), replaced: changes(results[0]) };
}

export interface RunOutputResponse {
  id: string;
  raw: string;
  code: string;
  metrics: MetricSample[];
}

/** Output of a run whose prompt is published (active or superseded runs). */
export async function readRunOutput(
  db: Database,
  bucket: RecordingsBucket,
  runId: string,
): Promise<RunOutputResponse> {
  if (!isUuid(runId)) throw notFound("Run not found", "run_not_found");
  const row = await db
    .prepare(
      `SELECT r.output_key FROM runs r JOIN prompts p ON p.id = r.prompt_id
       WHERE r.id = ?1 AND p.published_at IS NOT NULL`,
    )
    .bind(runId)
    .first<{ output_key: string }>();
  if (!row) throw notFound("Run not found", "run_not_found");
  const output = await getRunOutput(bucket, row.output_key);
  if (!output) throw notFound("Run output not found", "run_not_found");
  return { id: runId, raw: output.raw, code: output.code, metrics: output.metrics };
}

/* ------------------------------- handlers -------------------------------- */

const CATALOG_CACHE = {
  "cache-control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
};

function optionalParam<T>(url: URL, name: string, parse: (value: string) => T): T | null {
  const value = url.searchParams.get(name);
  return value ? parse(value) : null;
}

/** GET /api/prompts?kind=&category= */
export function handleListPrompts(request: Request, db: Database): Promise<Response> {
  return respond(async () => {
    const url = new URL(request.url);
    const prompts = await listPublishedPrompts(db, {
      kind: optionalParam(url, "kind", parseKind),
      category: optionalParam(url, "category", parseCategory),
    });
    return json({ prompts }, { headers: CATALOG_CACHE });
  });
}

/** GET /api/prompts/:slug */
export function handleGetPrompt(slug: string, db: Database): Promise<Response> {
  return respond(async () => {
    if (!SLUG_PATTERN.test(slug) || slug.length > 80)
      throw notFound("Prompt not found", "prompt_not_found");
    return json(await getPublishedPromptDetail(db, slug), { headers: CATALOG_CACHE });
  });
}

/** GET /api/runs/:id/output — immutable: a re-recording creates a new run id. */
export function handleRunOutput(
  runId: string,
  db: Database,
  bucket: RecordingsBucket | null | undefined,
  codeOnly = false,
): Promise<Response> {
  return respond(async () => {
    if (!bucket) throw new HttpError(503, "storage_unavailable", "Recordings are not configured");
    const output = await readRunOutput(db, bucket, runId);
    const headers = { "cache-control": "public, max-age=31536000, immutable" };
    if (codeOnly) {
      return new Response(output.code, {
        headers: { ...headers, "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
      });
    }
    return json(output, { headers });
  });
}
