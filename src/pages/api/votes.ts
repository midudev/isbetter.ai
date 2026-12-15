import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleVote } from "../../server/votes";

export const prerender = false;

export const POST: APIRoute = ({ request }) =>
  handleVote(request, {
    db: env.BATTLES_DB,
    secret: env.DUEL_SECRET,
    kv: env.RATE_LIMIT_KV,
  });
