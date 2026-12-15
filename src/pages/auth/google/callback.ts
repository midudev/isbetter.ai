import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleGoogleCallback } from "../../../server/google-oauth";

export const prerender = false;

export const GET: APIRoute = ({ request }) =>
  handleGoogleCallback(request, {
    db: env.BATTLES_DB,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
  });
