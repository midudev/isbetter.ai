import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleDuel } from "../../server/duels";

export const prerender = false;

export const GET: APIRoute = ({ request }) =>
  handleDuel(request, {
    db: env.BATTLES_DB,
    bucket: env.RECORDINGS,
    secret: env.DUEL_SECRET,
  });
