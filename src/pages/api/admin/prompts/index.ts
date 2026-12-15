import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleAdminUpsertPrompt } from "../../../../server/admin";

export const prerender = false;

export const POST: APIRoute = ({ request }) =>
  handleAdminUpsertPrompt(request, {
    db: env.BATTLES_DB,
    adminToken: env.ADMIN_TOKEN,
    adminEmails: env.ADMIN_EMAILS,
  });
