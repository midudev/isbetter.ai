import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleLeaderboard } from "../../server/leaderboard";

export const prerender = false;

export const GET: APIRoute = ({ request, locals }) => {
  // Stale caches are refreshed after the response via ctx.waitUntil.
  const ctx = locals.cfContext;
  return handleLeaderboard(request, {
    db: env.BATTLES_DB,
    waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : null,
  });
};
