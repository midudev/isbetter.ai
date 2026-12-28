# ⚔️ isbetter.ai

**Which AI model is better? Vote blind and find out.**

Two models get the same prompt. You don't know which is which. Pick the better result and see who made it. Every vote feeds a public leaderboard, next to the recorded outputs, their code, speed and cost.

**Live at [isbetter.ai](https://isbetter.ai)**

## Features

- **Blind duels** — compare two anonymous outputs (web pages, games, 3D scenes, animated explainers, SVG or short text answers), vote with ← / →, then see which models made them. Votes need a Google sign-in; the pick survives the sign-in round trip.
- **Leaderboard** — Bradley–Terry scores with 95% intervals, per category, next to measured speed and cost per run (plus a score-vs-cost chart).
- **Recorded battles** — every prompt with every model's output, code, timings, tokens and cost, recorded with `bun run record`.
- **Playground** — the original bring-your-own-keys arena at `/playground`:

### Playground

- **Side-by-side battles** — run one prompt against up to 6 models at once and watch every answer stream in.
- **Three views per result** — the raw **output**, the extracted **code**, and a sandboxed **live preview** of what the model built.
- **Blind mode** — hide and shuffle model identities so you judge the output, not the logo. Reveal whenever you're ready.
- **Battle metrics** — total time, time to first token, generation speed, tokens and estimated cost, with a timeline chart and per-metric winners.
- **Shareable battles** — publish a battle and send a link so anyone can review the results.
- **Local history** — every battle is saved in your browser so you can revisit or re-run it later.
- **Bring your own keys** — Direct provider keys stay in `localStorage`. OpenCode uses a local pairing code. API keys never touch our servers.

## Supported providers

| Provider | Notes |
| --- | --- |
| OpenRouter | Hundreds of models from every major lab through one key |
| OpenCode Go | Subscription models via the local connector |
| OpenCode Zen | Pay-as-you-go Console models via the local connector |
| OpenAI | GPT models |
| Anthropic | Claude models |
| Google Gemini | Gemini models |
| xAI | Grok models |
| DeepSeek | DeepSeek chat and reasoner models |
| Mistral AI | Mistral models |
| Groq | Ultra-fast open-model inference |
| Cerebras | Ultra-fast open-model inference |
| Local | Any OpenAI-compatible server (Ollama, LM Studio, llama.cpp, …) |

Models served through an inference provider (OpenRouter, OpenCode, Groq, Cerebras, local) also show the badge of the lab that created the model.

### OpenCode Go and Zen

OpenCode allows model discovery from a browser but its inference routes reject browser preflights. The [local connector](public/opencode.mjs) streams responses through your machine. It listens only on loopback and accepts a temporary pairing code from one site origin. Your OpenCode key stays in the terminal process.

1. Download the connector from the Playground key dialog, or use `public/opencode.mjs` in this repo. Set `OPENCODE_API_KEY` in your terminal environment.
2. With Node 24.2+ run `node opencode.mjs go` for [Go](https://opencode.ai/docs/console/go/) or `node opencode.mjs zen` for [pay-as-you-go Console](https://opencode.ai/docs/console/models/). To run both, use separate terminals. For a local site, append its origin, e.g. `node public/opencode.mjs go http://localhost:4321`.
3. Open `/playground`, press **K**, paste the printed pairing code in the matching field, and save. Allow local network access if prompted. Stop with Ctrl+C. Restarting generates a new code.

The connector lists compatible chat models and skips [free models restricted to OpenCode clients](https://opencode.ai/docs/console/api/inference/). Zen uses your balance. Go uses your subscription subject to your account’s billing settings.

### LAN and VPN servers

Enter a base URL such as `http://192.168.17.24:8080/v1` under Local. Bare private addresses try `/v1/models` first and fall back to `/models` on HTTP 404 or 405. Explicit prefixes are preserved. Enable CORS for your site origin on the model server. If the browser blocks plain HTTP from HTTPS, allow local network access, use HTTPS or forward the port to localhost.

## Tech stack

- [Astro](https://astro.build) with server routes on [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Tailwind CSS 4](https://tailwindcss.com) for styling
- [Cloudflare D1](https://developers.cloudflare.com/d1/) for shared battles, the curated catalog, users, votes and the leaderboard
- [Cloudflare R2](https://developers.cloudflare.com/r2/) for recorded run outputs (`runs/{runId}.json`)
- `bun test` for unit tests
- Streaming responses over SSE with a per-provider registry (`src/scripts/providers/`)

## Getting started

Requirements: **Node.js ≥ 24** and [Bun](https://bun.sh).

```sh
git clone https://github.com/midudev/ai-battle.git
cd ai-battle
bun install
bun run dev
```

Open `http://localhost:4321/playground`, press <kbd>K</kbd> to add at least one provider API key, pick your contenders and run a battle.

### Commands

| Command | Action |
| --- | --- |
| `bun run dev` | Start the local dev server at `localhost:4321` |
| `bun run build` | Build the production site to `./dist/` |
| `bun run preview` | Preview the production build locally |
| `bun run test` | Run the unit test suite (`bun test`) |
| `bun run check` | Type-check the project (`astro check`) |
| `bun run seed:dev [url]` | Fill the local dev site with sample prompts, runs, users and votes |
| `bun run record --target <url>` | Record the curated catalog through OpenRouter (see below) |

### Local setup (catalog, votes, sign-in)

The playground works without any of this. The catalog, blind duels, votes and the leaderboard need local secrets and the local D1/R2 bindings:

```sh
cp .dev.vars.example .dev.vars        # then fill it in:
#   DUEL_SECRET=$(openssl rand -hex 24)
#   ADMIN_TOKEN=$(openssl rand -hex 24)
#   ADMIN_EMAILS=you@example.com,dev@localhost
#   GOOGLE_CLIENT_ID= / GOOGLE_CLIENT_SECRET=   (optional locally)
npx cf d1 migrations apply 10f8e078-f740-4607-8043-aac144524e0f --local
CF_REMOTE_BINDINGS=false bunx astro dev --background  # local D1/R2, no remote AI session
bun run seed:dev http://localhost:4321   # default URL: http://localhost:4330
```

`bun run seed:dev` only runs against `localhost` / `127.0.0.1`. It upserts and publishes 3 visual prompts (sample pages in `scripts/seed/samples/`) and 4 text classics with synthetic metrics through the admin API, then inserts 40 fake users (`seed-N@example.test`) and a few hundred votes straight into the local D1 so the leaderboard has data. Re-running it is safe: existing runs are skipped and users/votes use `INSERT OR IGNORE`.

**Signing in locally:** without Google credentials, open `http://localhost:4321/auth/dev?returnTo=/` to sign in as `dev@localhost` (an admin if listed in `ADMIN_EMAILS`). The route only exists under `astro dev` and returns 404 in production builds. Session cookies are `Secure`; Chrome and Firefox accept them on `http://localhost`, but Safari may not, so test sign-in with one of those.

### Shared battles (Cloudflare D1)

Shared battle links are stored in a D1 database bound as `BATTLES_DB` (see `cloudflare.config.ts`). To set up your own, create it and put its id in `cloudflare.config.ts`:

```sh
npx cf d1 create --name ai-battle-results
npx cf d1 migrations apply <DATABASE_ID>
```

The API surface is small: `POST /api/battles` stores a battle and returns its id, `GET /api/battles/:id` fetches it for the `/battle` review page.

### Catalog, blind duels and leaderboard

Curated comparisons (same prompt → several models, recorded by the owner) live in the same D1 database (`migrations/0002_catalog_votes_auth.sql`), with each run's raw output, code and metric samples in the R2 bucket bound as `RECORDINGS`. See [Local setup](#local-setup-catalog-votes-sign-in) for `.dev.vars` and local migrations.

| Endpoint | Description |
| --- | --- |
| `GET /api/prompts?kind=&category=` | Published prompts with their models and stats |
| `GET /api/prompts/:slug` | Prompt, active runs (metadata) and a metrics summary |
| `GET /api/runs/:id/output` | A run's raw output, code and metrics (immutable). Append `?view=code` for a plain-text preview source. |
| `GET /api/duel?kind=visual\|text` | A blind A/B duel: prompt + two outputs + an encrypted token |
| `POST /api/votes` | `{ token, choice: "left" \| "right" }` — needs a session; returns the reveal |
| `GET /api/leaderboard?scope=all` | Bradley–Terry ratings with 95% CIs plus cost/speed averages per model |
| `GET /api/me` | The signed-in user, or `null` |
| `POST /api/admin/prompts` | Create or update a prompt (admin) |
| `GET /api/admin/prompts/:slug` | A prompt (drafts included) and its active runs (admin) |
| `POST /api/admin/prompts/:slug/publish` | Publish (or `{ "published": false }` to unpublish) a prompt (admin) |
| `POST /api/admin/runs` | Record a run for `promptSlug` (admin session or `Authorization: Bearer $ADMIN_TOKEN`) |

Duel tokens are AES-GCM encrypted so run ids (and therefore models) stay hidden until you vote. The leaderboard is recomputed lazily (at most every 10 minutes) from votes on published prompts.

### Sign in with Google

Voting requires a session, created by an OAuth 2.0 authorization-code flow with PKCE:

| Route | Description |
| --- | --- |
| `GET /auth/google?returnTo=/path` | Redirects to Google (`openid email profile`, account chooser). `503` until the client id/secret are set |
| `GET /auth/google/callback` | Validates `state`, exchanges the code, requires a verified email, creates the session and redirects to `returnTo` |
| `POST /auth/logout` | Form field `returnTo` (optional); same-origin only; `303` back |
| `GET /auth/dev?returnTo=/path` | Local-only sign-in as `dev@localhost` (`astro dev` only) |

`returnTo` must be a same-site path (`/…`, never `//…`); anything else falls back to `/`. On failure the user lands on `returnTo` with `?auth_error=cancelled | unverified_email | account_conflict | failed`.

Setup in the [Google Cloud console](https://console.cloud.google.com/apis/credentials):

1. Configure the OAuth consent screen (external, scopes `openid`, `email`, `profile`).
2. Create an **OAuth client ID** of type *Web application* with these authorized redirect URIs:
   - `http://localhost:4321/auth/google/callback` (plus any other local port you use)
   - `https://isbetter.ai/auth/google/callback`
3. Put the client id and secret in `.dev.vars` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) and in production with `npx cf workers secrets update <NAME> --worker isbetter-ai`.

### Recording the catalog

`scripts/record.mjs` streams every prompt × model pair in `scripts/catalog.json` (14 visual prompts, 6 text classics, 8 models) through OpenRouter, measures it like the playground (TTFT, generation time, token/cost timeline, real usage and cost) and stores it through the admin API. Pairs that already have an active run are skipped, so re-running only fills the gaps; failures never abort the batch.

```sh
export OPENROUTER_API_KEY=sk-or-…          # localhost targets also read .dev.vars
bun run record --target http://localhost:4321 --dry-run            # show the plan
bun run record --target http://localhost:4321 --prompt tetris --model openai/gpt-6.1-sol
ADMIN_TOKEN=… bun run record --target https://isbetter.ai --publish --concurrency 3
```

Options: `--prompt` / `--model` (repeat or comma-separate), `--publish` (publish each prompt afterwards), `--force` (re-record existing pairs), `--dry-run`, `--concurrency N` (default 3), `--timeout SEC`, `--catalog PATH`. The model ids in `catalog.json` are OpenRouter ids — confirm them at [openrouter.ai/models](https://openrouter.ai/models) before a full run (the script warns about ids OpenRouter does not list).

### Production setup

One-time Cloudflare setup (run these yourself; nothing in the repo runs them):

```sh
npx cf r2 buckets create --name isbetter-recordings
npx cf d1 migrations apply 10f8e078-f740-4607-8043-aac144524e0f
npx cf workers secrets update DUEL_SECRET --worker isbetter-ai  # openssl rand -hex 24
npx cf workers secrets update ADMIN_TOKEN --worker isbetter-ai  # openssl rand -hex 24
npx cf workers secrets update ADMIN_EMAILS --worker isbetter-ai  # e.g. you@example.com
npx cf workers secrets update GOOGLE_CLIENT_ID --worker isbetter-ai
npx cf workers secrets update GOOGLE_CLIENT_SECRET --worker isbetter-ai
```

Then deploy, and record content with `bun run record --target https://isbetter.ai --publish`.

## Project structure

```text
/
├── migrations/            # D1 schema migrations
├── public/                # Static assets (favicon, fonts)
├── scripts/
│   ├── catalog.json       # Prompts + models for the recording script
│   ├── record.mjs         # Record the catalog through OpenRouter (bun run record)
│   └── seed-dev.mjs       # Seed the local dev site (bun run seed:dev)
├── src/
│   ├── components/        # Arena components + site/ (duel, leaderboard, cards, charts, logo)
│   ├── layouts/           # Site layout: header, footer, sign-in sheet, meta tags
│   ├── pages/
│   │   ├── index.astro    # Landing (live duel, ranking, battles, classics)
│   │   ├── vote.astro     # Full-screen blind duels
│   │   ├── leaderboard.astro
│   │   ├── battles/       # Recorded battles gallery + detail
│   │   ├── playground.astro # The BYOK arena
│   │   ├── battle/        # Shared battle review page (/battle?id=…)
│   │   ├── auth/          # Google sign-in, logout and local dev sign-in
│   │   └── api/           # Shared battles, catalog, duels, votes, leaderboard
│   ├── scripts/
│   │   ├── site/          # Duel, previews, gallery and formatting for the site pages
│   │   ├── app.ts         # Arena logic
│   │   ├── battle.ts      # Battle review logic
│   │   ├── lib.ts         # Shared rendering and metric helpers
│   │   ├── model-icons.ts # Model brand icon registry
│   │   └── providers/     # Provider registry + SSE streaming
│   ├── server/            # Server modules (D1/R2 data layer, auth, ranking)
│   └── styles/            # design.css (site tokens) + global.css (arena, Tailwind 4)
└── cloudflare.config.ts   # Cloudflare Workers, D1, R2 and KV config (cf)
```

## Privacy

The playground stores direct provider keys and OpenCode pairing codes in your browser’s `localStorage`. The OpenCode connector holds its API key locally. Prompts are sent to the selected providers. Keys and local battle history never reach our servers.

What does reach the server:

- **Shared battles** — only when you explicitly choose to share one.
- **Sign in with Google** — your Google account id, email, name and avatar URL, stored to identify you. Sessions are random tokens kept in an HttpOnly cookie; only their SHA-256 hash is stored.
- **Votes** — which of two anonymous outputs you preferred in a blind duel, linked to your account (one vote per pair) and used, aggregated, for the public leaderboard.

## Contributing

Issues and pull requests are welcome! Please use the [issue templates](.github/ISSUE_TEMPLATE) to report bugs or request features, and keep commits following the [Conventional Commits](https://www.conventionalcommits.org) style.

## License

[FSL-1.1-MIT](LICENSE.md) (Functional Source License). You can use, copy, modify and redistribute the code for any purpose except building a competing product. Each release automatically becomes [MIT](https://opensource.org/license/mit) two years after publication.

---

Built with 💚 by [midudev](https://midu.dev) · [Keep isbetter.ai free — sponsor the project](https://github.com/sponsors/midudev)
