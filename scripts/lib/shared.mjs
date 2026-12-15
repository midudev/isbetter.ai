// Helpers shared by scripts/seed-dev.mjs and scripts/record.mjs.
// Dependency-free on purpose: Node built-ins + global fetch only.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalUrl(value) {
  try {
    return LOCAL_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** Parses .dev.vars (KEY=VALUE lines, # comments, optional quotes). */
export function readDevVars(path = join(ROOT, ".dev.vars")) {
  if (!existsSync(path)) return {};
  const vars = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return vars;
}

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Thin client for the admin API (Authorization: Bearer ADMIN_TOKEN). */
export function adminClient(baseUrl, token) {
  async function call(method, path, body) {
    let response;
    try {
      response = await fetch(new URL(path, baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new ApiError(`${method} ${path}: ${error.cause?.code || error.message}`, 0, "network");
    }
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}
    if (!response.ok) {
      const detail = data?.message || text.replace(/\s+/g, " ").slice(0, 160);
      throw new ApiError(
        `${method} ${path} → ${response.status} ${data?.error ?? ""} ${detail}`.trim(),
        response.status,
        data?.error ?? null,
      );
    }
    return data;
  }

  return {
    upsertPrompt: (prompt) => call("POST", "/api/admin/prompts", prompt),
    /** `{ prompt, runs }` (drafts included) or null when the prompt does not exist. */
    async getPrompt(slug) {
      try {
        return await call("GET", `/api/admin/prompts/${encodeURIComponent(slug)}`);
      } catch (error) {
        if (error.status === 404 && error.code === "prompt_not_found") return null;
        if (error.status === 404)
          throw new ApiError(
            `${error.message}\nGET /api/admin/prompts/:slug is missing: is the server running the current code?`,
            404,
            "route_missing",
          );
        throw error;
      }
    },
    recordRun: (run) => call("POST", "/api/admin/runs", run),
    publish: (slug, published = true) =>
      call("POST", `/api/admin/prompts/${encodeURIComponent(slug)}/publish`, { published }),
  };
}

/** Explains the usual auth failures instead of dumping a stack trace. */
export function explainAuthError(error, { local }) {
  if (!(error instanceof ApiError) || error.status !== 401) return null;
  return local
    ? "The dev server rejected ADMIN_TOKEN. If .dev.vars was created or changed after the server started, restart it (astro dev reads .dev.vars on start) and run this again."
    : "The server rejected ADMIN_TOKEN. Check that it matches the production secret (cf workers secrets update ADMIN_TOKEN --worker isbetter-ai --type secret_text).";
}

/** Mirror of extractCode() in src/scripts/lib.ts — keep them in sync. */
export function extractCode(text) {
  const blocks = [...text.matchAll(/```[\w+-]*[^\S\r\n]*\r?\n?([\s\S]*?)(?:```|$)/g)].map(
    (block) => block[1].trim(),
  );
  let html = blocks.find((block) => /<!doctype html|<html[\s>]/i.test(block));
  if (!html && blocks.length) html = blocks[0];
  if (!html) {
    const start = text.search(/<!doctype html|<html[\s>]/i);
    if (start >= 0) html = text.slice(start).trim();
  }
  return html || "";
}

/** Same estimate as estTokens() in src/scripts/lib.ts. */
export const estTokens = (text) => (text ? Math.max(1, Math.round(text.length / 4)) : 0);

/** Same algorithm as downsampleMetricSamples() in src/scripts/metrics.ts. */
export const MAX_METRIC_SAMPLES = 80;
export function downsampleMetricSamples(samples, maxPoints = MAX_METRIC_SAMPLES) {
  if (samples.length <= maxPoints || maxPoints < 2) return samples.slice(0, Math.max(1, maxPoints));
  const result = [samples[0]];
  const step = (samples.length - 1) / (maxPoints - 1);
  for (let index = 1; index < maxPoints - 1; index++) result.push(samples[Math.round(index * step)]);
  result.push(samples[samples.length - 1]);
  return result;
}

/** Fixed-width text table for the terminal. */
export function table(rows, columns) {
  const widths = columns.map((column) =>
    Math.max(column.length, ...rows.map((row) => String(row[column] ?? "").length)),
  );
  const line = (cells) => cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ");
  return [line(columns), line(widths.map((width) => "-".repeat(width))), ...rows.map((row) => line(columns.map((column) => row[column])))].join("\n");
}
