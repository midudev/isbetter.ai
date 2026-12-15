import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleAdminRecordRun } from "../../../server/admin";

export const prerender = false;

export const POST: APIRoute = ({ request }) =>
  handleAdminRecordRun(request, {
    db: env.BATTLES_DB,
    bucket: env.RECORDINGS,
    adminToken: env.ADMIN_TOKEN,
    adminEmails: env.ADMIN_EMAILS,
  });
