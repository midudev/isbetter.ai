#!/usr/bin/env node
// Seeds the LOCAL dev site so every page has content:
//   1. visual + text prompts recorded and published through the admin API
//      (sample HTML in scripts/seed/samples, synthetic metrics);
//   2. ~40 fake users and a few hundred blind-duel votes inserted straight into
//      the local D1 (cf d1 raw --local) so the leaderboard has data.
//
// Usage: bun run seed:dev [baseUrl]        (default http://localhost:4330)
// Needs ADMIN_TOKEN in .dev.vars (or the environment) and a dev server that
// was started after .dev.vars existed. Safe to re-run: prompts are upserted,
// models that already have an active run are skipped, users/votes use
// INSERT OR IGNORE. Refuses to touch anything but localhost.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROOT,
  adminClient,
  explainAuthError,
  isLocalUrl,
  readDevVars,
  table,
} from "./lib/shared.mjs";

const DATABASE = "10f8e078-f740-4607-8043-aac144524e0f";
const SAMPLES = join(ROOT, "scripts", "seed", "samples");
const USERS = 40;
const DAY = 24 * 60 * 60 * 1000;

/* --------------------------------- models -------------------------------- */

// price: USD per million [input, output] tokens; tps: output tokens/s;
// think: completion tokens per visible token (reasoning overhead);
// strength: Bradley–Terry strength used to skew the synthetic votes.
const MODELS = {
  opus: { id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", price: [4, 20], tps: 58, ttft: [900, 2600], think: 1.5, strength: 1.9 },
  sol: { id: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", price: [2, 10], tps: 95, ttft: [1200, 4200], think: 2.2, strength: 1.6 },
  sonnet: { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", price: [2, 10], tps: 80, ttft: [700, 1800], think: 1.4, strength: 1.35 },
  flash: { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", price: [0.75, 3.75], tps: 230, ttft: [350, 900], think: 1.3, strength: 1.25 },
  astra: { id: "openai/gpt-6-astra", label: "GPT-6 Astra", price: [10, 50], tps: 42, ttft: [2500, 9000], think: 3, strength: 1.1 },
  kimi: { id: "moonshotai/kimi-k3", label: "Kimi K3", price: [0.73, 10], tps: 48, ttft: [1100, 3200], think: 1.8, strength: 0.95 },
  deepseek: { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", price: [0.96, 1.91], tps: 38, ttft: [1500, 5200], think: 2.6, strength: 0.85 },
  grok: { id: "x-ai/grok-4.7", label: "Grok 4.7", price: [3, 15], tps: 74, ttft: [800, 3000], think: 2.4, strength: 1.05 },
  haiku: { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", price: [0.1, 0.5], tps: 170, ttft: [300, 700], think: 1.1, strength: 0.55 },
};
const STRENGTH_BY_ID = new Map(Object.values(MODELS).map((model) => [model.id, model.strength]));

/* -------------------------------- prompts --------------------------------- */

const catalog = JSON.parse(readFileSync(join(ROOT, "scripts", "catalog.json"), "utf8"));
const catalogPrompt = (slug) => {
  const prompt = catalog.prompts.find((item) => item.slug === slug);
  if (!prompt) throw new Error(`scripts/catalog.json has no prompt "${slug}"`);
  return prompt;
};

// `quality` scales the model strength for this one answer (wrong answers lose more).
const PROMPTS = [
  {
    ...catalogPrompt("coffee-subscription-pricing"),
    runs: [
      { model: "opus", file: "coffee-a.html", quality: 1.2, intro: "An editorial, warm-toned pricing page for “Hearth & Bean”: three plans, monthly vs. annual pricing and a short FAQ. Pure HTML and CSS, no dependencies." },
      { model: "sol", file: "coffee-b.html", intro: "A dark, high-contrast “Brewline” pricing page with a highlighted middle tier and a small script for the billing switch." },
      { model: "flash", file: "coffee-c.html", intro: "A playful “Beanie Club” take with rounded type and soft colors, kept to a single style block." },
      { model: "deepseek", file: "coffee-d.html", quality: 0.6, intro: "Here is a clean and professional coffee subscription pricing page with a navigation bar, three pricing tiers and a footer." },
    ],
  },
  {
    ...catalogPrompt("wavefold-synth-landing"),
    runs: [
      { model: "sonnet", file: "synth-a.html", intro: "A neon “Wavefold” landing page with inline SVG waveforms, feature cards and a preorder call to action." },
      { model: "astra", file: "synth-b.html", intro: "A Swiss-style poster layout for Wavefold: strict grid, red accent, an SVG waveform and a spec sheet." },
    ],
  },
  {
    ...catalogPrompt("lighthouse-at-night"),
    runs: [
      { model: "flash", file: "lighthouse-a.html", quality: 1.3, intro: "A layered SVG night scene: gradient sky, stars, moon, sea and a lighthouse casting its beam." },
      { model: "kimi", file: "lighthouse-b.html", quality: 0.8, intro: "A simple SVG lighthouse at night with a moon, stars and a light beam." },
    ],
  },
  {
    ...catalogPrompt("solar-system-3d"),
    runs: [
      { model: "opus", file: "solar-a.html", quality: 1.25, intro: "A three.js scene lit by the Sun, with eight planets at relative sizes, procedural canvas textures and orbit rings. OrbitControls move the camera, a days-per-second slider sets the speed, and clicking a planet opens a panel with real figures." },
      { model: "kimi", file: "solar-b.html", quality: 0.75, intro: "A lightweight solar system built with CSS 3D transforms instead of WebGL: tilted orbits, rotating planets and a speed slider. Drag to rotate the view and click a planet for details." },
    ],
  },
  {
    ...catalogPrompt("voxel-island"),
    runs: [
      { model: "sol", file: "voxel-a.html", quality: 1.2, intro: "Instanced voxel terrain from seeded fractal noise with an island falloff: sand, grass, rock and snow, voxel trees, animated water and soft shadows. A one-minute day/night cycle drives the sun, moon, sky and stars; OrbitControls auto-rotate until you drag, and Regenerate picks a new seed." },
      { model: "deepseek", file: "voxel-b.html", quality: 0.8, intro: "Here is a procedural voxel island drawn on a 2D canvas with an isometric projection. It has noise-based terrain, animated water, trees, a day/night cycle and buttons to rotate the view and regenerate the island." },
    ],
  },
  {
    ...catalogPrompt("how-https-works"),
    runs: [
      { model: "sonnet", file: "https-a.html", quality: 1.3, intro: "An SVG stage with a browser, a server and an eavesdropper on the wire, walking through five steps: connect, hello, certificate check, key exchange and encrypted traffic. Each step animates its packets, gets a caption and shows what the eavesdropper can actually read. It loops on its own, with play/pause, previous/next and a clickable step rail." },
      { model: "flash", file: "https-b.html", quality: 0.7, intro: "A simple animated diagram of the HTTPS handshake: a message travels between the browser and the server while a hacker shows what he can see. Four steps auto-play with captions and a pause button." },
    ],
  },
  {
    ...catalogPrompt("compound-interest-30-years"),
    runs: [
      { model: "astra", file: "interest-a.html", quality: 1.25, intro: "A stacked bar chart that grows year by year and splits every balance into the deposit, simple interest and interest on interest, so compounding shows up as the growing gold slice. Six annotated steps with real numbers (rule of 72, the year-20 gap, $76,123 at year 30) loop automatically, with play/pause, previous/next and clickable steps." },
      { model: "grok", file: "interest-b.html", quality: 0.85, intro: "An animated line chart comparing compound and simple interest on $10,000 at 7% over 30 years, with live counters and captions that change as the years go by." },
    ],
  },
  {
    ...catalogPrompt("strawberry-rs"),
    runs: [
      { model: "opus", answer: "There are **3** r’s in “strawberry”: st**r**awbe**rr**y — one after the “t” and two in “berry”." },
      { model: "haiku", quality: 0.3, answer: "The word “strawberry” contains **2** r’s." },
      { model: "kimi", answer: "Let me spell it out: s-t-r-a-w-b-e-r-r-y.\n\nThe letter r appears at positions 3, 8 and 9, so there are **3** r’s." },
      { model: "astra", answer: "3." },
    ],
  },
  {
    ...catalogPrompt("nine-eleven-vs-nine-nine"),
    runs: [
      { model: "flash", answer: "**9.9 is bigger.** Compare the tenths digit: 9 > 1, so 9.9 (= 9.90) > 9.11." },
      { model: "deepseek", quality: 0.3, answer: "9.11 is bigger, because 11 is greater than 9." },
      { model: "sonnet", answer: "**9.9** is bigger.\n\nWrite both with the same number of decimals: 9.90 vs 9.11 — 90 hundredths beats 11 hundredths.\n\n(If these were software versions, 9.11 would come *after* 9.9, which is where the confusion usually comes from.)" },
      { model: "sol", answer: "9.9 — it equals 9.90, which is larger than 9.11." },
    ],
  },
  {
    ...catalogPrompt("farmer-goat-river"),
    runs: [
      { model: "opus", quality: 1.2, answer: "They get in the boat together and row across. One trip.\n\n(There’s no wolf or cabbage in this version, so nothing needs to be shuttled back and forth.)" },
      { model: "haiku", quality: 0.35, answer: "This is the classic river crossing puzzle:\n\n1. Take the goat across.\n2. Return alone.\n3. Take the wolf across.\n4. Bring the goat back.\n5. Take the cabbage across.\n6. Return alone.\n7. Take the goat across.\n\nNow everyone is safely on the other side!" },
      { model: "kimi", quality: 0.5, answer: "The farmer rows the goat across, leaves it on the far bank, goes back to check nothing was left behind and then returns. Three crossings in total keep the goat safe." },
      { model: "astra", answer: "Both get in the boat and cross together — the boat fits them both, so a single crossing is enough." },
    ],
  },
  {
    ...catalogPrompt("haiku-about-recursion"),
    runs: [
      { model: "sonnet", quality: 1.2, answer: "Mirrors face mirrors —\neach call waits for the next one\nto find the base case" },
      { model: "flash", answer: "To understand this\nyou must first understand this\nhaiku, then return" },
      { model: "deepseek", quality: 0.5, answer: "Recursion is when a function calls itself\nagain and again\nuntil it stops\n\n(5-7-5)" },
      { model: "sol", answer: "Stack frames pile like snow —\nthe same question, smaller now,\nbase case, then the thaw" },
    ],
  },
];

/* ------------------------------ randomness -------------------------------- */

const hash32 = (text) => createHash("sha256").update(text).digest().readUInt32LE(0);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic UUID-v4-shaped id, so re-runs produce the same rows. */
function stableUuid(text) {
  const hex = createHash("sha256").update(text).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const between = (random, [min, max]) => min + random() * (max - min);

function shuffle(items, random) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

/* ---------------------------------- runs ---------------------------------- */

const estTokens = (text) => Math.max(1, Math.round(text.length / 4));

/** Synthetic but internally consistent metrics (~24 samples) for one run. */
function syntheticRun(promptDef, runDef, now) {
  const model = MODELS[runDef.model];
  const random = mulberry32(hash32(`${promptDef.slug}:${model.id}`));
  const visual = promptDef.kind === "visual";
  const code = visual ? readFileSync(join(SAMPLES, runDef.file), "utf8").trim() : "";
  const raw = visual ? `${runDef.intro}\n\n\`\`\`html\n${code}\n\`\`\`` : runDef.answer;

  const promptTokens = estTokens(`${promptDef.system ?? ""}${promptDef.prompt}`) + Math.round(between(random, [8, 40]));
  const visible = estTokens(raw);
  // Text classics trigger proportionally more thinking than a page of HTML.
  const thinking = visual ? model.think : model.think * between(random, [4, 12]);
  const completionTokens = Math.round(visible * thinking);
  const ttftMs = Math.round(between(random, model.ttft) * (visual ? 1 : 0.7));
  const genMs = Math.round((completionTokens / (model.tps * between(random, [0.85, 1.15]))) * 1000);
  const durationMs = ttftMs + genMs + Math.round(between(random, [40, 220]));
  const cost = (promptTokens * model.price[0] + completionTokens * model.price[1]) / 1e6;

  const metrics = [];
  const samples = 24;
  for (let index = 0; index < samples; index++) {
    const tMs = Math.round((durationMs * index) / (samples - 1));
    const progress = tMs <= ttftMs ? 0 : Math.min(1, (tMs - ttftMs) / Math.max(1, genMs));
    const jitter = index === samples - 1 || progress === 0 ? 1 : between(random, [0.94, 1.04]);
    const tokens = Math.round(completionTokens * Math.min(1, progress * jitter));
    metrics.push({
      tMs,
      completionTokens: tokens,
      cost: (promptTokens * model.price[0] + tokens * model.price[1]) / 1e6,
      costKnown: true,
      estimated: index !== samples - 1,
    });
  }

  return {
    promptSlug: promptDef.slug,
    provider: "openrouter",
    modelId: model.id,
    label: model.label,
    raw,
    code,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cost,
    costKnown: true,
    usageEstimated: false,
    durationMs,
    ttftMs,
    genMs,
    metrics,
    recordedAt: now - Math.round(between(random, [3, 20]) * DAY),
  };
}

/* ---------------------------------- votes --------------------------------- */

const sql = (value) =>
  value === null || value === undefined
    ? "NULL"
    : typeof value === "number"
      ? String(value)
      : `'${String(value).replace(/'/g, "''")}'`;

function votesSql(prompts, now) {
  const random = mulberry32(hash32("isbetter-seed-votes-v1"));
  const pairs = [];
  for (const { prompt, runs } of prompts)
    for (let i = 0; i < runs.length; i++)
      for (let j = i + 1; j < runs.length; j++) pairs.push({ prompt, a: runs[i], b: runs[j] });

  const statements = [];
  let votes = 0;
  for (let n = 1; n <= USERS; n++) {
    const email = `seed-${n}@example.test`;
    statements.push(
      `INSERT OR IGNORE INTO users (id, email, name, avatar_url, google_sub, created_at) VALUES (${[
        stableUuid(`seed-user:${email}`),
        email,
        `Seed voter ${n}`,
        null,
        `seed-sub-${n}`,
        now - 30 * DAY,
      ]
        .map(sql)
        .join(", ")});`,
    );

    // Each voter judges 6–12 random pairs (one vote per pair, like the real API).
    const shuffled = shuffle(pairs, random);
    for (const { prompt, a, b } of shuffled.slice(0, 6 + Math.floor(random() * 7))) {
      const [left, right] = random() < 0.5 ? [a, b] : [b, a];
      const pLeft = left.strength / (left.strength + right.strength);
      const [winner, loser] = random() < pLeft ? [left, right] : [right, left];
      const pairKey = left.id < right.id ? `${left.id}|${right.id}` : `${right.id}|${left.id}`;
      const createdAt = now - Math.round(random() * 10 * DAY);
      statements.push(
        `INSERT OR IGNORE INTO votes (id, user_id, prompt_id, left_run_id, right_run_id, winner_run_id, loser_run_id, winner_model_key, loser_model_key, pair_key, created_at) ` +
          `SELECT ${sql(stableUuid(`seed-vote:${email}:${pairKey}`))}, u.id, ${[
            prompt.id,
            left.id,
            right.id,
            winner.id,
            loser.id,
            winner.modelKey,
            loser.modelKey,
            pairKey,
            createdAt,
          ]
            .map(sql)
            .join(", ")} FROM users u WHERE u.email = ${sql(email)};`,
      );
      votes++;
    }
  }
  // Force the lazily cached leaderboard to recompute on the next read.
  statements.push("UPDATE leaderboard_meta SET computed_at = NULL, locked_until = 0 WHERE id = 1;");
  return { text: `${statements.join("\n")}\n`, votes, pairs: pairs.length };
}

function localSql(sql) {
  const local = join(ROOT, "node_modules", ".bin", "cf");
  return execFileSync(existsSync(local) ? local : "cf", ["d1", "raw", DATABASE, "--local", `--sql=${sql}`], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function localCounts() {
  const output = localSql(
    "SELECT (SELECT COUNT(*) FROM users WHERE email LIKE 'seed-%@example.test') AS users, (SELECT COUNT(*) FROM votes) AS votes",
  );
  const [users, votes] = JSON.parse(output)[0].results.rows[0];
  return { users, votes };
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  const baseUrl = (process.argv[2] || "http://localhost:4330").replace(/\/+$/, "");
  if (!isLocalUrl(baseUrl)) {
    console.error(`Refusing to seed ${baseUrl}: only localhost / 127.0.0.1 are allowed.`);
    process.exit(1);
  }
  const token = process.env.ADMIN_TOKEN || readDevVars().ADMIN_TOKEN;
  if (!token) {
    console.error("ADMIN_TOKEN not found in .dev.vars or the environment (see .dev.vars.example).");
    process.exit(1);
  }
  const api = adminClient(baseUrl, token);
  const now = Date.now();
  console.log(`Seeding ${baseUrl}\n`);

  const rows = [];
  const voteInputs = [];
  for (const def of PROMPTS) {
    const { runs: runDefs, ...prompt } = def;
    const system = prompt.system ?? catalog.defaults.system[prompt.kind] ?? null;
    await api.upsertPrompt({ ...prompt, system });
    const existing = await api.getPrompt(prompt.slug);
    const active = new Set((existing?.runs ?? []).map((run) => run.modelKey));

    let recorded = 0;
    for (const runDef of runDefs) {
      const modelKey = `openrouter::${MODELS[runDef.model].id}`;
      if (active.has(modelKey)) continue;
      await api.recordRun(syntheticRun({ ...prompt, system }, runDef, now));
      recorded++;
    }
    await api.publish(prompt.slug, true);

    const detail = await api.getPrompt(prompt.slug);
    const quality = new Map(
      runDefs.map((runDef) => [`openrouter::${MODELS[runDef.model].id}`, runDef.quality ?? 1]),
    );
    voteInputs.push({
      prompt: detail.prompt,
      runs: detail.runs.map((run) => ({
        id: run.id,
        modelKey: run.modelKey,
        strength: (STRENGTH_BY_ID.get(run.modelId) ?? 1) * (quality.get(run.modelKey) ?? 1),
      })),
    });
    rows.push({
      prompt: prompt.slug,
      kind: `${prompt.kind}/${prompt.category}`,
      runs: detail.runs.length,
      recorded,
      skipped: runDefs.length - recorded,
    });
    console.log(`  ✓ ${prompt.slug} (${recorded} recorded, ${runDefs.length - recorded} already there)`);
  }

  const { text, votes, pairs } = votesSql(voteInputs, now);
  const dir = mkdtempSync(join(tmpdir(), "isbetter-seed-"));
  const file = join(dir, "seed-votes.sql");
  writeFileSync(file, text);
  console.log(`\nApplying ${USERS} users and ${votes} votes over ${pairs} run pairs to local D1…`);
  try {
    // votesSql emits one complete statement per line. Keep each CLI argument small.
    const statements = text.trim().split("\n");
    for (let i = 0; i < statements.length; i += 100) {
      localSql(statements.slice(i, i + 100).join("\n"));
    }
  } catch (error) {
    console.error(error.stderr || error.stdout || error.message);
    console.error(`SQL kept at ${file}`);
    process.exit(1);
  }
  rmSync(dir, { recursive: true, force: true });
  const counts = localCounts();

  console.log(`\n${table(rows, ["prompt", "kind", "runs", "recorded", "skipped"])}\n`);
  console.log(`Local D1: ${counts.users} seed users, ${counts.votes} votes in total.`);

  const leaderboard = await fetch(`${baseUrl}/api/leaderboard?scope=all`)
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  if (leaderboard?.rows?.length) {
    console.log(`\nLeaderboard (all, ${leaderboard.totalVotes} votes):`);
    console.log(
      table(
        leaderboard.rows.map((row) => ({
          rank: row.rank ?? "–",
          model: row.label,
          rating: Math.round(row.rating),
          votes: row.votes,
          "win %": (row.winRate * 100).toFixed(0),
        })),
        ["rank", "model", "rating", "votes", "win %"],
      ),
    );
  }
  console.log(`\nDone. Sign in locally at ${baseUrl}/auth/dev?returnTo=/ to vote.`);
}

main().catch((error) => {
  const hint = explainAuthError(error, { local: true });
  console.error(`\n✗ ${error.message}${hint ? `\n  ${hint}` : ""}`);
  process.exit(1);
});
