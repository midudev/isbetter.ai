-- Curated catalog (prompts + recorded runs), users and sessions, blind duel
-- votes and the cached leaderboard. Heavy run payloads (raw output, code,
-- metric samples) live in R2 under runs/{runId}.json; D1 keeps metadata only.

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  system TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('visual', 'text')),
  category TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- NULL = draft: never served by public endpoints, duels or the leaderboard.
  published_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_prompts_published ON prompts (published_at)
  WHERE published_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  prompt_id TEXT NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  -- "<provider>::<modelId>", same convention as shared battles.
  model_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  label TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  ttft_ms INTEGER,
  gen_ms INTEGER,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  cost_known INTEGER NOT NULL DEFAULT 0 CHECK (cost_known IN (0, 1)),
  usage_estimated INTEGER NOT NULL DEFAULT 0 CHECK (usage_estimated IN (0, 1)),
  output_key TEXT NOT NULL,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  -- Re-recording a model for a prompt deactivates the previous run (votes stay).
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_active_prompt_model
  ON runs (prompt_id, model_key) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_runs_prompt ON runs (prompt_id);
CREATE INDEX IF NOT EXISTS idx_runs_model_key ON runs (model_key);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT,
  avatar_url TEXT,
  google_sub TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  -- SHA-256 hex of the random session token; the raw token only lives in the cookie.
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS votes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  prompt_id TEXT NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  left_run_id TEXT NOT NULL,
  right_run_id TEXT NOT NULL,
  winner_run_id TEXT NOT NULL,
  loser_run_id TEXT NOT NULL,
  winner_model_key TEXT NOT NULL,
  loser_model_key TEXT NOT NULL,
  -- The two run ids sorted and joined with "|": one vote per user and pair.
  pair_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, pair_key),
  CHECK (left_run_id <> right_run_id),
  CHECK (winner_run_id IN (left_run_id, right_run_id)),
  CHECK (loser_run_id IN (left_run_id, right_run_id)),
  CHECK (winner_run_id <> loser_run_id)
);

CREATE INDEX IF NOT EXISTS idx_votes_winner_loser ON votes (winner_model_key, loser_model_key);
CREATE INDEX IF NOT EXISTS idx_votes_loser ON votes (loser_model_key);
CREATE INDEX IF NOT EXISTS idx_votes_prompt_pair ON votes (prompt_id, pair_key);

-- Bradley-Terry ratings per scope ('all', 'visual' / 'text', or a category),
-- recomputed lazily from votes on published prompts.
CREATE TABLE IF NOT EXISTS leaderboard (
  scope TEXT NOT NULL,
  model_key TEXT NOT NULL,
  label TEXT NOT NULL,
  provider TEXT NOT NULL,
  rating REAL NOT NULL,
  ci_low REAL NOT NULL,
  ci_high REAL NOT NULL,
  votes INTEGER NOT NULL,
  wins INTEGER NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (scope, model_key)
);

-- Single-row bookkeeping for the leaderboard cache: when it was last computed
-- (even if a scope ended up empty) and a short lock so concurrent readers do
-- not all recompute at once.
CREATE TABLE IF NOT EXISTS leaderboard_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  computed_at INTEGER,
  votes INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO leaderboard_meta (id, computed_at, votes, locked_until)
VALUES (1, NULL, 0, 0);
