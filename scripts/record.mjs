#!/usr/bin/env node
// Records the curated catalog: streams every (prompt × model) pair from
// scripts/catalog.json through OpenRouter, measures it like the arena does
// (ttft, generation time, token/cost timeline) and stores it through the
// admin API (POST /api/admin/prompts + /api/admin/runs).
//
//   node scripts/record.mjs --target <baseUrl> [--prompt slug] [--model id]
//                           [--publish] [--dry-run] [--force] [--concurrency 3]
//
// --prompt / --model    repeat or comma-separate to narrow the batch
// --publish             publish each prompt once its runs are recorded
// --dry-run             print the plan; no OpenRouter calls, no writes
// --force               re-record pairs that already have an active run
// --concurrency N       parallel streams (default 3)
// --timeout SEC         per-request timeout (default 900)
// --catalog PATH        alternative catalog file
//
// Env: OPENROUTER_API_KEY and ADMIN_TOKEN. For a localhost target they are
// also read from .dev.vars. OPENROUTER_BASE_URL overrides the API base (for
// testing against a mock). Failures are reported and never abort the batch;
// re-running only records what is missing.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ROOT,
  adminClient,
  downsampleMetricSamples,
  estTokens,
  explainAuthError,
  extractCode,
  isLocalUrl,
  readDevVars,
  table,
} from "./lib/shared.mjs";

const OPENROUTER = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
const MAX_FIELD_CHARS = 650_000; // parseSharedBattleResult limit for raw / code
const SAMPLE_GAP_MS = 250; // same minimum gap as the arena timeline

/* ---------------------------------- args ---------------------------------- */

const { values: args } = parseArgs({
  options: {
    target: { type: "string" },
    prompt: { type: "string", multiple: true },
    model: { type: "string", multiple: true },
    publish: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    concurrency: { type: "string", default: "3" },
    timeout: { type: "string", default: "900" },
    catalog: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

const usage = `Usage: node scripts/record.mjs --target <baseUrl> [--prompt slug] [--model id] [--publish] [--dry-run] [--force] [--concurrency 3]`;
if (args.help) {
  console.log(usage);
  process.exit(0);
}
if (!args.target || !/^https?:\/\//.test(args.target)) {
  console.error(`--target must be the site URL (e.g. http://localhost:4330 or https://isbetter.ai)\n${usage}`);
  process.exit(1);
}

const target = args.target.replace(/\/+$/, "");
const local = isLocalUrl(target);
const dryRun = args["dry-run"];
const concurrency = Math.max(1, Math.min(10, Number.parseInt(args.concurrency, 10) || 3));
const timeoutMs = Math.max(30, Number.parseInt(args.timeout, 10) || 900) * 1000;
const list = (values) => (values ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);

const devVars = local ? readDevVars() : {};
const adminToken = process.env.ADMIN_TOKEN || devVars.ADMIN_TOKEN || "";
const openRouterKey = process.env.OPENROUTER_API_KEY || devVars.OPENROUTER_API_KEY || "";

/* --------------------------------- catalog -------------------------------- */

const catalogPath = resolve(ROOT, args.catalog ?? "scripts/catalog.json");
const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
const catalogModels = (catalog.models ?? []).map((model) =>
  typeof model === "string" ? { id: model } : model,
);

const promptFilter = list(args.prompt);
const unknownPrompts = promptFilter.filter((slug) => !catalog.prompts.some((p) => p.slug === slug));
if (unknownPrompts.length) {
  console.error(`Unknown prompt slug(s): ${unknownPrompts.join(", ")}`);
  process.exit(1);
}
const prompts = catalog.prompts
  .filter((prompt) => !promptFilter.length || promptFilter.includes(prompt.slug))
  .map((prompt) => ({
    ...prompt,
    system: prompt.system ?? catalog.defaults?.system?.[prompt.kind] ?? null,
  }));

const modelFilter = list(args.model);
const models = modelFilter.length
  ? modelFilter.map((id) => catalogModels.find((model) => model.id === id) ?? { id })
  : catalogModels;

/* ------------------------------- OpenRouter ------------------------------- */

/** Public model list: display names, per-token prices, and a sanity check of the ids. */
async function openRouterModels() {
  try {
    const response = await fetch(`${OPENROUTER}/models`);
    if (!response.ok) return null;
    const { data } = await response.json();
    return new Map(
      data.map((model) => [
        model.id,
        {
          name: String(model.name || model.id),
          prompt: Number.parseFloat(model.pricing?.prompt),
          completion: Number.parseFloat(model.pricing?.completion),
        },
      ]),
    );
  } catch {
    return null;
  }
}

const cleanName = (name) => name.replace(/^[^:]+:\s*/, "").replace(/\s*\(.*?\)\s*$/, "");

function sseEvents(buffer) {
  const frames = buffer.split("\n\n");
  const rest = frames.pop() ?? "";
  const events = [];
  for (const frame of frames) {
    const data = [];
    for (const line of frame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) events.push(data.join("\n"));
  }
  return { events, rest };
}

const textFrom = (value) => (typeof value === "string" ? value : "");

/** Same extraction as parseOpenAIChunk() in src/scripts/providers/registry.ts. */
function parseChunk(json) {
  const choice = json?.choices?.[0] ?? {};
  const delta = choice.delta ?? {};
  const details = Array.isArray(delta.reasoning_details) ? delta.reasoning_details : [];
  return {
    content: textFrom(delta.content),
    reasoning:
      textFrom(delta.reasoning_content) ||
      textFrom(delta.reasoning) ||
      details.map((item) => textFrom(item?.text || item?.summary)).join(""),
    usage: json?.usage ?? null,
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

async function openStream(body, signal) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${OPENROUTER}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${openRouterKey}`,
        "content-type": "application/json",
        "HTTP-Referer": "https://isbetter.ai",
        "X-Title": "isbetter.ai",
      },
      body: JSON.stringify(body),
      signal,
    });
    if (response.ok && response.body) return response;
    const text = await response.text().catch(() => "");
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= 2) {
      let message = text.slice(0, 300);
      try {
        message = JSON.parse(text).error?.message || message;
      } catch {}
      throw new Error(`OpenRouter ${response.status}: ${message}`);
    }
    await new Promise((done) => setTimeout(done, 2_000 * 2 ** attempt));
  }
}

/**
 * Streams one completion and measures it like the arena: ttft = request →
 * first content/reasoning token, genMs = first → last token, cumulative
 * completion tokens sampled every ≥250 ms (chars / 4 while streaming, then
 * rescaled to the final usage), at most 80 samples.
 */
async function streamCompletion({ model, prompt, price, onProgress }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timed out")), timeoutMs);
  const startedAt = performance.now();
  let firstTokenAt = null;
  let lastTokenAt = null;
  let raw = "";
  let reasoning = "";
  let usage = {};
  let finishReason = null;
  let streamError = null;
  const metrics = [{ tMs: 0, completionTokens: 0, cost: 0, costKnown: Boolean(price), estimated: true }];
  const promptEstimate = estTokens(`${prompt.system ?? ""}${prompt.prompt}`);

  const sample = () => {
    const tMs = performance.now() - startedAt;
    if (tMs - metrics.at(-1).tMs < SAMPLE_GAP_MS) return;
    const completionTokens = estTokens(`${reasoning}${raw}`);
    metrics.push({
      tMs,
      completionTokens,
      cost: price ? promptEstimate * price.prompt + completionTokens * price.completion : 0,
      costKnown: Boolean(price),
      estimated: true,
    });
    onProgress?.(completionTokens, tMs);
  };

  try {
    const response = await openStream(
      {
        model: model.id,
        messages: [
          ...(prompt.system ? [{ role: "system", content: prompt.system }] : []),
          { role: "user", content: prompt.prompt },
        ],
        stream: true,
        usage: { include: true },
        reasoning: { enabled: true },
      },
      controller.signal,
    );

    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
      const { events, rest } = sseEvents(buffer);
      buffer = rest;
      for (const data of events) {
        if (data.trim() === "[DONE]") {
          done = true;
          break;
        }
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        if (json.error) {
          streamError = json.error.message || JSON.stringify(json.error);
          done = true;
          break;
        }
        const parsed = parseChunk(json);
        if (parsed.finishReason) finishReason = parsed.finishReason;
        if (parsed.usage) usage = { ...usage, ...parsed.usage };
        if (parsed.content || parsed.reasoning) {
          const now = performance.now();
          firstTokenAt ??= now;
          lastTokenAt = now;
          raw += parsed.content;
          reasoning += parsed.reasoning;
          sample();
        }
      }
      if (done) break;
    }
  } finally {
    clearTimeout(timer);
  }

  const end = performance.now();
  const durationMs = end - startedAt;
  if (streamError) throw new Error(`stream error: ${streamError}`);
  if (!raw.trim()) throw new Error("empty response");

  const usageEstimated =
    typeof usage.completion_tokens !== "number" || typeof usage.prompt_tokens !== "number";
  const completionTokens = usage.completion_tokens ?? estTokens(`${reasoning}${raw}`);
  const promptTokens = usage.prompt_tokens ?? promptEstimate;
  const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;
  const cost =
    typeof usage.cost === "number"
      ? usage.cost
      : price
        ? promptTokens * price.prompt + completionTokens * price.completion
        : null;

  // Rescale the live estimates to the real totals (as the arena does), then close the series.
  const last = metrics.at(-1);
  const tokenScale = last.completionTokens > 0 ? completionTokens / last.completionTokens : 1;
  const costScale = cost !== null && last.costKnown && last.cost > 0 ? cost / last.cost : 1;
  const series = metrics.map((point) => ({
    ...point,
    completionTokens: Math.round(point.completionTokens * tokenScale),
    cost: point.cost * costScale,
  }));
  const final = {
    tMs: durationMs,
    completionTokens,
    cost: cost ?? 0,
    costKnown: cost !== null,
    estimated: usageEstimated,
  };
  if (Math.abs(series.at(-1).tMs - durationMs) < 1) series[series.length - 1] = final;
  else series.push(final);

  return {
    raw,
    finishReason,
    durationMs,
    ttftMs: firstTokenAt != null ? firstTokenAt - startedAt : durationMs,
    genMs: firstTokenAt != null ? (lastTokenAt ?? end) - firstTokenAt : durationMs,
    promptTokens,
    completionTokens,
    totalTokens,
    cost: cost ?? 0,
    costKnown: cost !== null,
    usageEstimated,
    metrics: downsampleMetricSamples(series),
  };
}

/* ---------------------------------- main ---------------------------------- */

const seconds = (ms) => (ms == null ? "" : `${(ms / 1000).toFixed(1)}s`);
const money = (value, known = true) => (known ? `$${value.toFixed(4)}` : "?");
const thousands = (value) => (value == null ? "" : value.toLocaleString("en-US"));

async function runPool(items, limit, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
}

async function main() {
  if (!local && !process.env.ADMIN_TOKEN && !dryRun) {
    console.error("ADMIN_TOKEN must be set in the environment for a non-local target.");
    process.exit(1);
  }
  if (!dryRun && !adminToken) {
    console.error("ADMIN_TOKEN is missing (environment, or .dev.vars for localhost).");
    process.exit(1);
  }
  if (!dryRun && !openRouterKey) {
    console.error("OPENROUTER_API_KEY is missing (environment, or .dev.vars for localhost).");
    process.exit(1);
  }
  if (!prompts.length || !models.length) {
    console.error("Nothing to record: no prompts or models selected.");
    process.exit(1);
  }

  const api = adminToken ? adminClient(target, adminToken) : null;
  console.log(
    `${dryRun ? "DRY RUN · " : ""}Target ${target} · ${prompts.length} prompt(s) × ${models.length} model(s) · concurrency ${concurrency}${args.force ? " · --force" : ""}${args.publish ? " · --publish" : ""}\n`,
  );

  const directory = await openRouterModels();
  if (!directory) console.warn("! Could not load the OpenRouter model list (labels fall back to ids).");
  const unknownModels = new Set(
    directory ? models.filter((model) => !directory.has(model.id)).map((model) => model.id) : [],
  );
  for (const id of unknownModels) console.warn(`! ${id} is not listed on OpenRouter — check the id.`);
  const labelFor = (model) =>
    model.label || (directory?.get(model.id) ? cleanName(directory.get(model.id).name) : model.id);
  const priceFor = (model) => {
    const info = directory?.get(model.id);
    return info && Number.isFinite(info.prompt) && Number.isFinite(info.completion)
      ? { prompt: info.prompt, completion: info.completion }
      : null;
  };

  // Upsert prompts (not in dry runs) and find what is already recorded.
  const active = new Map();
  for (const prompt of prompts) {
    const { slug, title, kind, category, system } = prompt;
    if (!dryRun) await api.upsertPrompt({ slug, title, kind, category, prompt: prompt.prompt, system });
    const existing = api ? await api.getPrompt(slug) : null;
    active.set(slug, new Set((existing?.runs ?? []).map((run) => run.modelKey)));
  }

  const tasks = [];
  const results = [];
  for (const prompt of prompts)
    for (const model of models) {
      const row = { prompt: prompt.slug, model: model.id, status: "", time: "", ttft: "", "tok/s": "", tokens: "", cost: "", note: "" };
      results.push(row);
      if (unknownModels.has(model.id)) {
        row.status = "failed";
        row.note = "unknown model id";
      } else if (!args.force && active.get(prompt.slug).has(`openrouter::${model.id}`)) {
        row.status = "skipped";
        row.note = "already recorded";
      } else {
        row.status = dryRun ? "planned" : "pending";
        tasks.push({ prompt, model, row });
      }
    }

  if (dryRun) {
    if (!api) console.log("(no ADMIN_TOKEN: cannot tell which pairs are already recorded)\n");
    console.log(table(results, ["prompt", "model", "status", "note"]));
    console.log(`\n${tasks.length} run(s) would be recorded.`);
    return;
  }

  const inFlight = new Map();
  const ticker = setInterval(() => {
    for (const [key, progress] of inFlight)
      console.log(`  … ${key} ${seconds(progress.tMs)} · ~${thousands(progress.tokens)} tok`);
  }, 30_000);

  await runPool(tasks, concurrency, async ({ prompt, model, row }, index) => {
    const key = `${prompt.slug} × ${model.id}`;
    const step = `[${index + 1}/${tasks.length}]`;
    console.log(`${step} ▶ ${key}`);
    inFlight.set(key, { tokens: 0, tMs: 0 });
    const recordedAt = Date.now();
    try {
      const run = await streamCompletion({
        model,
        prompt,
        price: priceFor(model),
        onProgress: (tokens, tMs) => inFlight.set(key, { tokens, tMs }),
      });
      Object.assign(row, {
        time: seconds(run.durationMs),
        ttft: seconds(run.ttftMs),
        "tok/s": run.genMs > 0 ? Math.round((run.completionTokens * 1000) / run.genMs) : "",
        tokens: thousands(run.completionTokens),
        cost: money(run.cost, run.costKnown),
      });

      const code = prompt.kind === "visual" ? extractCode(run.raw) : "";
      if (run.finishReason === "length" || run.finishReason === "max_tokens")
        throw new Error("hit the output token limit (truncated)");
      if (prompt.kind === "visual" && !code) throw new Error("no HTML code block in the answer");
      if (prompt.kind === "visual" && (run.raw.match(/```/g)?.length ?? 0) % 2 === 1)
        throw new Error("unclosed code block (truncated)");
      if (run.raw.length > MAX_FIELD_CHARS || code.length > MAX_FIELD_CHARS)
        throw new Error("output too large to store");

      await api.recordRun({
        promptSlug: prompt.slug,
        provider: "openrouter",
        modelId: model.id,
        label: labelFor(model),
        raw: run.raw,
        code,
        promptTokens: run.promptTokens,
        completionTokens: run.completionTokens,
        totalTokens: run.totalTokens,
        cost: run.cost,
        costKnown: run.costKnown,
        usageEstimated: run.usageEstimated,
        durationMs: run.durationMs,
        ttftMs: run.ttftMs,
        genMs: run.genMs,
        metrics: run.metrics,
        recordedAt,
      });
      row.status = "recorded";
      console.log(`${step} ✓ ${key} · ${row.time} · ttft ${row.ttft} · ${row.tokens} tok · ${row.cost}`);
    } catch (error) {
      row.status = "failed";
      row.note = String(error?.message || error).replace(/\s+/g, " ").slice(0, 80);
      console.log(`${step} ✗ ${key} · ${error?.message || error}`);
      const hint = explainAuthError(error, { local });
      if (hint) console.log(`  ${hint}`);
    } finally {
      inFlight.delete(key);
    }
  });
  clearInterval(ticker);

  if (args.publish) {
    console.log("");
    for (const prompt of prompts) {
      try {
        const detail = await api.getPrompt(prompt.slug);
        const runs = detail?.runs.length ?? 0;
        if (!runs) {
          console.log(`  – ${prompt.slug}: not published (no runs)`);
          continue;
        }
        await api.publish(prompt.slug, true);
        console.log(`  ✓ published ${prompt.slug} (${runs} run${runs === 1 ? "" : "s"})${runs < 2 ? " — duels need at least 2" : ""}`);
      } catch (error) {
        console.log(`  ✗ publish ${prompt.slug}: ${error.message}`);
      }
    }
  }

  const count = (status) => results.filter((row) => row.status === status).length;
  console.log(`\n${table(results, ["prompt", "model", "status", "time", "ttft", "tok/s", "tokens", "cost", "note"])}`);
  const spent = results.reduce((sum, row) => sum + (row.cost.startsWith?.("$") ? Number(row.cost.slice(1)) : 0), 0);
  console.log(
    `\n${count("recorded")} recorded · ${count("skipped")} skipped · ${count("failed")} failed · ~$${spent.toFixed(2)} spent`,
  );
  if (count("failed")) process.exitCode = 1;
}

main().catch((error) => {
  const hint = explainAuthError(error, { local });
  console.error(`\n✗ ${error.message}${hint ? `\n  ${hint}` : ""}`);
  process.exit(1);
});
