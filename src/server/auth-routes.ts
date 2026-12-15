/**
 * Browser-facing auth plumbing shared by the sign-in routes: `returnTo`
 * validation, redirects that carry cookies, POST /auth/logout and the
 * local-only GET /auth/dev sign-in. The Google flow lives in google-oauth.ts.
 */

import { clearedSessionCookie, createSession, destroySession } from "./auth";
import type { Database } from "./db";
import { HttpError, NO_STORE } from "./http";

export const MAX_RETURN_TO_LENGTH = 512;

/** Values of the `auth_error` query param added to `returnTo` when sign-in fails. */
export type AuthErrorCode = "cancelled" | "failed" | "unverified_email" | "account_conflict";

const RETURN_BASE = "https://return-to.invalid";

/**
 * A same-site path, or "/": one leading "/" (never "//" or "/\", which browsers
 * treat as another host), no control characters, at most 512 chars.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > MAX_RETURN_TO_LENGTH) return "/";
  if (value[0] !== "/" || value[1] === "/" || value[1] === "\\") return "/";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    if (new URL(value, RETURN_BASE).origin !== RETURN_BASE) return "/";
  } catch {
    return "/";
  }
  return value;
}

/**
 * The redirect target after a sign-in attempt: `returnTo` without any stale
 * `auth_error`, plus the new one when given.
 */
export function returnLocation(returnTo: string, authError?: AuthErrorCode): string {
  const url = new URL(safeReturnTo(returnTo), RETURN_BASE);
  url.searchParams.delete("auth_error");
  if (authError) url.searchParams.set("auth_error", authError);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function redirect(
  location: string,
  { status = 302, cookies = [] }: { status?: number; cookies?: string[] } = {},
): Response {
  const headers = new Headers({ location, ...NO_STORE });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status, headers });
}

export function plainText(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE },
  });
}

/** True when the browser says the request comes from another origin. */
export function isCrossOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin !== new URL(request.url).origin;
}

async function formReturnTo(request: Request): Promise<string> {
  try {
    return safeReturnTo((await request.formData()).get("returnTo"));
  } catch {
    return "/";
  }
}

/** POST /auth/logout — optional form field `returnTo`; 303 back to it. */
export async function handleLogout(request: Request, { db }: { db: Database }): Promise<Response> {
  if (isCrossOrigin(request)) return plainText("Cross-site sign-out is not allowed.", 403);
  const returnTo = await formReturnTo(request);
  let clearing: string;
  try {
    clearing = await destroySession(request, db);
  } catch (error) {
    // Still drop the cookie; the orphan session row expires on its own.
    console.error(error);
    clearing = clearedSessionCookie();
  }
  return redirect(returnLocation(returnTo), { status: 303, cookies: [clearing] });
}

/** The fixed local account used by GET /auth/dev. */
export const DEV_USER = { sub: "dev-local", email: "dev@localhost", name: "Dev user" } as const;

/** Creates the local dev user once (by `google_sub`) and returns its id. */
export async function upsertDevUser(db: Database, now = Date.now()): Promise<string> {
  await db
    .prepare(
      `INSERT INTO users (id, email, name, avatar_url, google_sub, created_at)
       VALUES (?1, ?2, ?3, NULL, ?4, ?5) ON CONFLICT DO NOTHING`,
    )
    .bind(crypto.randomUUID(), DEV_USER.email, DEV_USER.name, DEV_USER.sub, now)
    .run();
  const row = await db
    .prepare("SELECT id FROM users WHERE google_sub = ?1")
    .bind(DEV_USER.sub)
    .first<{ id: string }>();
  if (!row)
    throw new HttpError(409, "account_conflict", `${DEV_USER.email} belongs to another account`);
  return row.id;
}

/**
 * GET /auth/dev?returnTo=/path — signs in as the local dev user. Only enabled
 * under `astro dev` (the route passes `import.meta.env.DEV`); 404 otherwise.
 */
export async function handleDevLogin(
  request: Request,
  { db, enabled }: { db: Database; enabled: boolean },
  now = Date.now(),
): Promise<Response> {
  if (!enabled) return plainText("Not found", 404);
  const returnTo = safeReturnTo(new URL(request.url).searchParams.get("returnTo"));
  try {
    const session = await createSession(db, await upsertDevUser(db, now), now);
    return redirect(returnLocation(returnTo), { cookies: [session.cookie] });
  } catch (error) {
    console.error(error);
    return redirect(returnLocation(returnTo, "failed"));
  }
}
