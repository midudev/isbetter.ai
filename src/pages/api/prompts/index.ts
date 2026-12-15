import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleListPrompts } from "../../../server/catalog";

export const prerender = false;

export const GET: APIRoute = ({ request }) => handleListPrompts(request, env.BATTLES_DB);
