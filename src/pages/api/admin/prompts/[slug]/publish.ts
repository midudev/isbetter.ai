import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleAdminPublishPrompt } from "../../../../../server/admin";

export const prerender = false;

export const POST: APIRoute = ({ request, params }) =>
  handleAdminPublishPrompt(request, params.slug || "", {
    db: env.BATTLES_DB,
    adminToken: env.ADMIN_TOKEN,
    adminEmails: env.ADMIN_EMAILS,
  });
