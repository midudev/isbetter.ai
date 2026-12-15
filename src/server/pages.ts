/* =========================================================================
   Data loaders for server-rendered pages. They never throw: a page can always
   render, showing an empty state instead of a 500 when a binding is missing.
   ========================================================================= */
import { env } from "cloudflare:workers";
import { getSessionUser, type SessionUser } from "./auth";
import { allRows } from "./db";
import {
  getPublishedPromptDetail,
  listPublishedPrompts,
  type CatalogFilters,
  type PromptDetail,
  type PromptListItem,
} from "./catalog";
import { isDuelSecretConfigured } from "./duel-token";
import { createDuel, type Duel } from "./duels";
import { HttpError } from "./http";
import { readLeaderboard, type Leaderboard, type WaitUntil } from "./leaderboard";
import { getRunOutput, runOutputKey } from "./recordings";
import type { MetricSample } from "../scripts/metrics";

const users = new WeakMap<Request, Promise<SessionUser | null>>();

/** Session user, looked up once per request (layout and page share it). */
export function currentUser(request: Request): Promise<SessionUser | null> {
  let user = users.get(request);
  if (!user) {
    user = getSessionUser(request, env.BATTLES_DB).catch((error) => {
      console.error(error);
      return null;
    });
    users.set(request, user);
  }
  return user;
}

export interface PageError {
  code: string;
  message: string;
}

const toPageError = (error: unknown): PageError => {
  if (error instanceof HttpError) return { code: error.code, message: error.message };
  console.error(error);
  return { code: "error", message: "Something went wrong. Try again in a moment." };
};

export interface DuelFilter {
  kind?: "visual" | "text" | null;
  category?: string | null;
}

export async function loadDuel(
  request: Request,
  { kind = null, category = null }: DuelFilter = {},
): Promise<{ duel: Duel | null; error: PageError | null }> {
  if (!isDuelSecretConfigured(env.DUEL_SECRET) || !env.RECORDINGS)
    return { duel: null, error: { code: "duels_unavailable", message: "Duels aren't available right now." } };
  try {
    const user = await currentUser(request);
    const duel = await createDuel(env.BATTLES_DB, env.RECORDINGS, env.DUEL_SECRET, {
      kind,
      category,
      userId: user?.id ?? null,
    });
    return { duel, error: null };
  } catch (error) {
    return { duel: null, error: toPageError(error) };
  }
}

export async function loadLeaderboard(
  scope: string,
  waitUntil?: WaitUntil | null,
  { compact = false } = {},
): Promise<Leaderboard | null> {
  try {
    return await readLeaderboard(env.BATTLES_DB, scope, { waitUntil, compact });
  } catch (error) {
    console.error(error);
    return null;
  }
}

export async function loadCategories(): Promise<string[]> {
  try {
    const rows = await allRows<{ category: string }>(
      env.BATTLES_DB.prepare("SELECT DISTINCT category FROM prompts WHERE published_at IS NOT NULL ORDER BY category"),
    );
    return rows.map(({ category }) => category);
  } catch (error) {
    console.error(error);
    return [];
  }
}

export async function loadPrompts(filters: CatalogFilters = {}): Promise<PromptListItem[]> {
  try {
    return await listPublishedPrompts(env.BATTLES_DB, filters);
  } catch (error) {
    console.error(error);
    return [];
  }
}

export interface RunWithOutput {
  output: string;
  metrics: MetricSample[];
}

/** Prompt detail plus every run's output, read from R2 in parallel. */
export async function loadBattle(
  slug: string,
): Promise<(PromptDetail & { outputs: Map<string, RunWithOutput> }) | null> {
  try {
    const detail = await getPublishedPromptDetail(env.BATTLES_DB, slug);
    const outputs = new Map<string, RunWithOutput>();
    await Promise.all(
      detail.runs.map(async (row) => {
        const output = await getRunOutput(env.RECORDINGS, runOutputKey(row.id));
        if (!output) return;
        outputs.set(row.id, {
          output: detail.prompt.kind === "visual" ? output.code : output.raw,
          metrics: output.metrics,
        });
      }),
    );
    return { ...detail, outputs };
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) console.error(error);
    return null;
  }
}
