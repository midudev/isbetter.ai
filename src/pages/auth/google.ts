import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleGoogleStart } from "../../server/google-oauth";

export const prerender = false;

export const GET: APIRoute = ({ request }) =>
  handleGoogleStart(request, {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    devHint: import.meta.env.DEV,
  });
