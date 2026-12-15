/** Blind duel votes (logged-in users only, no ties) and the post-vote reveal. */

import { getSessionUser, type SessionUser } from "./auth";
import { allRows, changes, type Database } from "./db";
import { isDuelSecretConfigured, openDuelToken } from "./duel-token";
import { pairKey } from "./duels";
import { MIN_VOTES } from "./ranking";
import {
  HttpError,
  NO_STORE,
  badRequest,
  isRecord,
  json,
  rateLimitHeaders,
  readJsonBody,
  respond,
} from "./http";
import {
  clientIp,
  consumeRateLimit,
  type RateLimitConfig,
  type RateLimitResult,
  type RateLimitStore,
} from "./rate-limit";

/** Per user + IP cap on POST /api/votes. */
export const VOTE_RATE_LIMIT: RateLimitConfig = {
  limit: 60,
  windowSec: 10 * 60,
  prefix: "rl:vote",
};

const MAX_VOTE_BODY_BYTES = 4_096;

export type DuelChoice = "left" | "right";

export interface RevealedModel {
  modelKey: string;
  label: string;
  provider: string;
  modelId: string;
  runId: string;
  /** Overall leaderboard standing before this vote is counted (cache). */
  standing: { rank: number | null; rating: number | null };
}

export interface VoteReveal {
  choice: DuelChoice;
  winner: DuelChoice;
  left: RevealedModel;
  right: RevealedModel;
  /** All votes cast on this model pair (any prompt), including this one. */
  agreement: {
    votes: number;
    /** Votes that picked the same model as this user. */
    agreeing: number;
    /** 0–100, one decimal. */
    percent: number;
  };
}

interface VoteRunRow {
  id: string;
  prompt_id: string;
  model_key: string;
  provider: string;
  model_id: string;
  label: string;
}

type Standing = RevealedModel["standing"];

const revealed = (row: VoteRunRow, standing?: Standing): RevealedModel => ({
  modelKey: row.model_key,
  label: row.label,
  provider: row.provider,
  modelId: row.model_id,
  runId: row.id,
  standing: standing ?? { rank: null, rating: null },
});

/** Rank among non-provisional models in the cached overall leaderboard. */
async function readStandings(db: Database): Promise<Map<string, Standing>> {
  const rows = await allRows<{ model_key: string; rating: number; votes: number }>(
    db.prepare(
      "SELECT model_key, rating, votes FROM leaderboard WHERE scope = 'all' ORDER BY rating DESC, model_key",
    ),
  );
  let rank = 0;
  return new Map(
    rows.map((row) => {
      const ranked = Number(row.votes) >= MIN_VOTES;
      return [
        row.model_key,
        { rank: ranked ? ++rank : null, rating: Math.round(Number(row.rating)) },
      ];
    }),
  );
}

export function parseChoice(value: unknown): DuelChoice {
  if (value === "left" || value === "right") return value;
  throw badRequest("choice must be 'left' or 'right'", "invalid_choice");
}

export async function castVote(
  db: Database,
  secret: string,
  userId: string,
  token: string,
  choice: DuelChoice,
  now = Date.now(),
): Promise<VoteReveal> {
  const opened = await openDuelToken(token, secret, now);
  if (!opened.ok) {
    if (opened.reason === "expired")
      throw new HttpError(410, "duel_expired", "This duel expired. Load a new one.");
    throw badRequest("Invalid duel token", "invalid_token");
  }
  const { promptId, leftRunId, rightRunId } = opened.payload;

  // Superseded (inactive) runs are fine: the user judged what they were shown.
  const rows = await allRows<VoteRunRow>(
    db
      .prepare(
        `SELECT r.id, r.prompt_id, r.model_key, r.provider, r.model_id, r.label
         FROM runs r JOIN prompts p ON p.id = r.prompt_id
         WHERE r.id IN (?1, ?2) AND p.published_at IS NOT NULL`,
      )
      .bind(leftRunId, rightRunId),
  );
  const left = rows.find((row) => row.id === leftRunId);
  const right = rows.find((row) => row.id === rightRunId);
  if (
    !left ||
    !right ||
    left.id === right.id ||
    left.prompt_id !== promptId ||
    right.prompt_id !== promptId ||
    left.model_key === right.model_key
  )
    throw new HttpError(410, "duel_unavailable", "This duel is no longer available");

  const [winner, loser] = choice === "left" ? [left, right] : [right, left];
  const inserted = await db
    .prepare(
      `INSERT INTO votes (id, user_id, prompt_id, left_run_id, right_run_id, winner_run_id,
         loser_run_id, winner_model_key, loser_model_key, pair_key, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (user_id, pair_key) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(),
      userId,
      promptId,
      left.id,
      right.id,
      winner.id,
      loser.id,
      winner.model_key,
      loser.model_key,
      pairKey(left.id, right.id),
      now,
    )
    .run();
  if (changes(inserted) === 0)
    throw new HttpError(409, "already_voted", "You already voted on this duel");

  const [tally, standings] = await Promise.all([
    db
    .prepare(
      `SELECT COUNT(*) AS votes, COALESCE(SUM(winner_model_key = ?1), 0) AS agreeing
       FROM votes
       WHERE (winner_model_key = ?1 AND loser_model_key = ?2)
          OR (winner_model_key = ?2 AND loser_model_key = ?1)`,
    )
    .bind(winner.model_key, loser.model_key)
    .first<{ votes: number; agreeing: number }>(),
    readStandings(db).catch(() => new Map<string, Standing>()),
  ]);
  const votes = Number(tally?.votes ?? 0);
  const agreeing = Number(tally?.agreeing ?? 0);

  return {
    choice,
    winner: choice,
    left: revealed(left, standings.get(left.model_key)),
    right: revealed(right, standings.get(right.model_key)),
    agreement: {
      votes,
      agreeing,
      percent: votes ? Math.round((agreeing / votes) * 1000) / 10 : 0,
    },
  };
}

export interface VoteDeps {
  db: Database;
  secret?: string | null;
  kv?: RateLimitStore | null;
}

async function applyRateLimit(
  kv: RateLimitStore,
  request: Request,
  user: SessionUser,
): Promise<RateLimitResult | undefined> {
  let rate: RateLimitResult;
  try {
    rate = await consumeRateLimit(kv, `${user.id}:${clientIp(request)}`, VOTE_RATE_LIMIT);
  } catch (error) {
    // Votes are authenticated, so a KV hiccup should not block voting.
    console.error(error);
    return undefined;
  }
  if (!rate.ok)
    throw new HttpError(
      429,
      "rate_limited",
      `Easy there — too many votes. Try again in ${rate.retryAfterSec}s.`,
      rateLimitHeaders(rate),
    );
  return rate;
}

/** POST /api/votes { token, choice } */
export function handleVote(
  request: Request,
  deps: VoteDeps,
  now = Date.now(),
): Promise<Response> {
  return respond(async () => {
    const user = await getSessionUser(request, deps.db, now);
    if (!user) return json({ error: "login_required" }, { status: 401, headers: NO_STORE });
    if (!isDuelSecretConfigured(deps.secret))
      throw new HttpError(503, "duels_unavailable", "Duels are not configured");

    const rate = deps.kv ? await applyRateLimit(deps.kv, request, user) : undefined;

    const body = await readJsonBody(request, MAX_VOTE_BODY_BYTES);
    if (!isRecord(body)) throw badRequest("Body must be an object");
    if (typeof body.token !== "string" || !body.token)
      throw badRequest("token is required", "invalid_token");
    const reveal = await castVote(
      deps.db,
      deps.secret,
      user.id,
      body.token,
      parseChoice(body.choice),
      now,
    );
    return json(reveal, {
      status: 201,
      headers: { ...NO_STORE, ...(rate ? rateLimitHeaders(rate) : {}) },
    });
  });
}
