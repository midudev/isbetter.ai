import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleAdminGetPrompt } from "../../../../../server/admin";

export const prerender = false;

export const GET: APIRoute = ({ request, params }) =>
  handleAdminGetPrompt(request, params.slug || "", {
    db: env.BATTLES_DB,
    adminToken: env.ADMIN_TOKEN,
    adminEmails: env.ADMIN_EMAILS,
  });
