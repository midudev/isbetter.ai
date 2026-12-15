import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleRunOutput } from "../../../../server/catalog";

export const prerender = false;

export const GET: APIRoute = ({ params, url }) =>
  handleRunOutput(params.id || "", env.BATTLES_DB, env.RECORDINGS, url.searchParams.get("view") === "code");
