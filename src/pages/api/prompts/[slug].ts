import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleGetPrompt } from "../../../server/catalog";

export const prerender = false;

export const GET: APIRoute = ({ params }) => handleGetPrompt(params.slug || "", env.BATTLES_DB);
