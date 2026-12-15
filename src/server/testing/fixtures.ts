/** Shared builders for the server tests. */

import { createSession, upsertGoogleUser, type SessionUser } from "../auth";
import {
  parsePromptInput,
  parseRunInput,
  recordRun,
  setPromptPublished,
  upsertPrompt,
  type Prompt,
  type PromptKind,
  type RunMeta,
} from "../catalog";
import type { Database } from "../db";
import type { RecordingsBucket } from "../recordings";

export const DUEL_SECRET = "test-duel-secret-0123456789abcdef0123456789";
export const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123456789";

export function runBody(
  promptSlug: string,
  provider: string,
  modelId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    promptSlug,
    provider,
    modelId,
    label: `${modelId} label`,
    raw: `Here you go\n\`\`\`html\n<p>${modelId}</p>\n\`\`\``,
    code: `<p>${modelId}</p>`,
    promptTokens: 20,
    completionTokens: 600,
    totalTokens: 620,
    cost: 0.012,
    costKnown: true,
    usageEstimated: false,
    durationMs: 6_400,
    ttftMs: 400,
    genMs: 6_000,
    metrics: [
      { tMs: 0, completionTokens: 0, cost: 0, costKnown: true, estimated: true },
      { tMs: 6_400, completionTokens: 600, cost: 0.012, costKnown: true, estimated: false },
    ],
    ...overrides,
  };
}

export async function seedPrompt(
  db: Database,
  slug: string,
  {
    kind = "visual" as PromptKind,
    category = "game",
    published = true,
    now = 1_000,
  } = {},
): Promise<Prompt> {
  const { prompt } = await upsertPrompt(
    db,
    parsePromptInput({
      slug,
      title: `Title ${slug}`,
      prompt: `Build ${slug}`,
      kind,
      category,
    }),
    now,
  );
  return published ? setPromptPublished(db, slug, true, now) : prompt;
}

export async function seedRun(
  db: Database,
  bucket: RecordingsBucket,
  promptSlug: string,
  provider: string,
  modelId: string,
  overrides: Record<string, unknown> = {},
): Promise<RunMeta> {
  const { run } = await recordRun(
    db,
    bucket,
    parseRunInput(runBody(promptSlug, provider, modelId, overrides)),
    2_000,
  );
  return run;
}

export async function seedUser(
  db: Database,
  name: string,
  now = Date.now(),
): Promise<{ user: SessionUser; cookie: string }> {
  const user = await upsertGoogleUser(
    db,
    { sub: `sub-${name}`, email: `${name}@example.com`, name, picture: null },
    now,
  );
  const session = await createSession(db, user.id, now);
  return { user, cookie: `ib_session=${session.token}` };
}
