/**
 * Admin endpoints for curating the catalog. Auth: an admin session or
 * `Authorization: Bearer <ADMIN_TOKEN>` (batch recording script).
 */

import { MAX_SHARED_BATTLE_BYTES } from "../scripts/shared-battle";
import { requireAdmin, type AuthDeps } from "./auth";
import {
  MAX_PROMPT_BODY_BYTES,
  findPromptBySlug,
  listActiveRuns,
  parsePromptInput,
  parseRunInput,
  parseSlug,
  recordRun,
  setPromptPublished,
  upsertPrompt,
} from "./catalog";
import {
  HttpError,
  NO_STORE,
  badRequest,
  isRecord,
  json,
  notFound,
  readJsonBody,
  respond,
} from "./http";
import type { RecordingsBucket } from "./recordings";

export interface AdminDeps extends AuthDeps {
  bucket?: RecordingsBucket | null;
}

/** POST /api/admin/prompts — create, or update when the slug exists. */
export function handleAdminUpsertPrompt(
  request: Request,
  deps: AdminDeps,
  now = Date.now(),
): Promise<Response> {
  return respond(async () => {
    await requireAdmin(request, deps);
    const input = parsePromptInput(await readJsonBody(request, MAX_PROMPT_BODY_BYTES));
    const { prompt, created } = await upsertPrompt(deps.db, input, now);
    return json({ prompt }, { status: created ? 201 : 200, headers: NO_STORE });
  });
}

/**
 * GET /api/admin/prompts/:slug — the prompt (drafts included) and its active
 * runs, so the recording script can skip models that are already recorded.
 */
export function handleAdminGetPrompt(
  request: Request,
  slug: string,
  deps: AdminDeps,
): Promise<Response> {
  return respond(async () => {
    await requireAdmin(request, deps);
    const prompt = await findPromptBySlug(deps.db, parseSlug(slug), { includeDrafts: true });
    if (!prompt) throw notFound("Prompt not found", "prompt_not_found");
    const runs = await listActiveRuns(deps.db, prompt.id);
    return json({ prompt, runs }, { headers: NO_STORE });
  });
}

/** POST /api/admin/prompts/:slug/publish — optional body `{ "published": false }` unpublishes. */
export function handleAdminPublishPrompt(
  request: Request,
  slug: string,
  deps: AdminDeps,
  now = Date.now(),
): Promise<Response> {
  return respond(async () => {
    await requireAdmin(request, deps);
    const body = await readJsonBody(request, 1_024, { optional: true });
    let published = true;
    if (body !== undefined) {
      if (!isRecord(body)) throw badRequest("Body must be an object");
      if (body.published !== undefined) {
        if (typeof body.published !== "boolean")
          throw badRequest("published must be a boolean");
        published = body.published;
      }
    }
    const prompt = await setPromptPublished(deps.db, parseSlug(slug), published, now);
    return json({ prompt }, { headers: NO_STORE });
  });
}

/** POST /api/admin/runs — record a run for `promptSlug`. */
export function handleAdminRecordRun(
  request: Request,
  deps: AdminDeps,
  now = Date.now(),
): Promise<Response> {
  return respond(async () => {
    await requireAdmin(request, deps);
    if (!deps.bucket)
      throw new HttpError(503, "storage_unavailable", "Recordings are not configured");
    const input = parseRunInput(await readJsonBody(request, MAX_SHARED_BATTLE_BYTES));
    const result = await recordRun(deps.db, deps.bucket, input, now);
    return json(result, { status: 201, headers: NO_STORE });
  });
}
