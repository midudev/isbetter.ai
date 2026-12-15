import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleLogout } from "../../server/auth-routes";

export const prerender = false;

export const POST: APIRoute = ({ request }) => handleLogout(request, { db: env.BATTLES_DB });
