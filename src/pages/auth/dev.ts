import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleDevLogin } from "../../server/auth-routes";

export const prerender = false;

/** Local-only sign-in (dev@localhost) so voting can be tested without Google. */
export const GET: APIRoute = ({ request }) =>
  handleDevLogin(request, { db: env.BATTLES_DB, enabled: import.meta.env.DEV });
