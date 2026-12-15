import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleMe } from "../../server/auth";

export const prerender = false;

export const GET: APIRoute = ({ request }) =>
  handleMe(request, { db: env.BATTLES_DB, adminEmails: env.ADMIN_EMAILS });
