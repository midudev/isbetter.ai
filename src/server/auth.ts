/**
 * Sessions and admin checks. The Google OAuth flow lives in google-oauth.ts; it
 * only needs `upsertGoogleUser` + `createSession` once Google has verified the
 * user (pass verified emails only).
 */

import type { Database } from "./db";
import { HttpError, NO_STORE, badRequest, json, respond } from "./http";

export const SESSION_COOKIE = "ib_session";
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
/** Shorter ADMIN_TOKEN values are ignored (bearer access disabled). */
export const MIN_ADMIN_TOKEN_LENGTH = 32;

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

interface UserRow {
  id: string;
  email: string;
  name: string | null;
  avatar_url: string | null;
  google_sub: string | null;
}

const toSessionUser = (row: UserRow): SessionUser => ({
  id: row.id,
  email: row.email,
  name: row.name,
  avatarUrl: row.avatar_url,
});

const toHex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 32 random bytes, base64url (43 chars). */
export function generateSessionToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

const sessionCookie = (value: string, maxAge: number) =>
  `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/** `Set-Cookie` value that removes the session cookie. */
export const clearedSessionCookie = () => sessionCookie("", 0);

export async function getSessionUser(
  request: Request,
  db: Database,
  now = Date.now(),
): Promise<SessionUser | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || !SESSION_TOKEN_PATTERN.test(token)) return null;
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.avatar_url, u.google_sub
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ?1 AND s.expires_at > ?2`,
    )
    .bind(await sha256Hex(token), now)
    .first<UserRow>();
  return row ? toSessionUser(row) : null;
}

export interface CreatedSession {
  /** Raw token: only ever sent to the browser inside the cookie. */
  token: string;
  /** Value for a `Set-Cookie` header. */
  cookie: string;
  expiresAt: number;
}

export async function createSession(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<CreatedSession> {
  const token = generateSessionToken();
  const expiresAt = now + SESSION_TTL_SEC * 1000;
  await db.batch([
    // Opportunistic cleanup of this user's expired sessions.
    db.prepare("DELETE FROM sessions WHERE user_id = ?1 AND expires_at <= ?2").bind(userId, now),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
      )
      .bind(await sha256Hex(token), userId, now, expiresAt),
  ]);
  return { token, cookie: sessionCookie(token, SESSION_TTL_SEC), expiresAt };
}

/** Deletes the current session (if any) and returns a clearing `Set-Cookie` value. */
export async function destroySession(request: Request, db: Database): Promise<string> {
  const token = readCookie(request, SESSION_COOKIE);
  if (token && SESSION_TOKEN_PATTERN.test(token)) {
    await db
      .prepare("DELETE FROM sessions WHERE id = ?1")
      .bind(await sha256Hex(token))
      .run();
  }
  return clearedSessionCookie();
}

export interface GoogleProfile {
  sub: string;
  email: string;
  name?: string | null;
  picture?: string | null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function optionalText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, maxLength);
  return trimmed || null;
}

/**
 * Finds the user by Google `sub`, else links an existing account with the same
 * email, else creates one. Refreshes name, avatar and email on every login.
 */
export async function upsertGoogleUser(
  db: Database,
  profile: GoogleProfile,
  now = Date.now(),
): Promise<SessionUser> {
  const sub = typeof profile.sub === "string" ? profile.sub.trim() : "";
  const email = typeof profile.email === "string" ? profile.email.trim().toLowerCase() : "";
  if (!sub || sub.length > 255) throw badRequest("Invalid Google subject");
  if (email.length > 320 || !EMAIL_PATTERN.test(email)) throw badRequest("Invalid email");
  const name = optionalText(profile.name, 200);
  const picture = optionalText(profile.picture, 2048);
  const avatarUrl = picture && /^https:\/\//i.test(picture) ? picture : null;

  const select = "SELECT id, email, name, avatar_url, google_sub FROM users";
  const bySub = await db.prepare(`${select} WHERE google_sub = ?1`).bind(sub).first<UserRow>();
  if (bySub) {
    try {
      await db
        .prepare("UPDATE users SET email = ?1, name = ?2, avatar_url = ?3 WHERE id = ?4")
        .bind(email, name, avatarUrl, bySub.id)
        .run();
    } catch {
      throw new HttpError(409, "account_conflict", "Email already belongs to another account");
    }
    return { id: bySub.id, email, name, avatarUrl };
  }

  const byEmail = await db.prepare(`${select} WHERE email = ?1`).bind(email).first<UserRow>();
  if (byEmail) {
    if (byEmail.google_sub && byEmail.google_sub !== sub)
      throw new HttpError(409, "account_conflict", "Email already belongs to another account");
    await db
      .prepare("UPDATE users SET google_sub = ?1, name = ?2, avatar_url = ?3 WHERE id = ?4")
      .bind(sub, name, avatarUrl, byEmail.id)
      .run();
    return { id: byEmail.id, email: byEmail.email, name, avatarUrl };
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO users (id, email, name, avatar_url, google_sub, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(id, email, name, avatarUrl, sub, now)
    .run();
  return { id, email, name, avatarUrl };
}

export function parseAdminEmails(value: string | null | undefined): Set<string> {
  return new Set(
    (value || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdmin(
  user: Pick<SessionUser, "email"> | null | undefined,
  adminEmails: string | null | undefined,
): boolean {
  return Boolean(user && parseAdminEmails(adminEmails).has(user.email.trim().toLowerCase()));
}

/** Constant-time string comparison (hashes first so lengths do not leak). */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(left);
  const y = new Uint8Array(right);
  let diff = 0;
  for (let index = 0; index < x.length; index++) diff |= x[index] ^ y[index];
  return diff === 0;
}

export interface AuthDeps {
  db: Database;
  adminToken?: string | null;
  adminEmails?: string | null;
}

export type AdminAccess =
  | { via: "token"; user: null }
  | { via: "session"; user: SessionUser };

/**
 * Accepts `Authorization: Bearer <ADMIN_TOKEN>` (batch recording script) or a
 * session whose email is listed in ADMIN_EMAILS. Throws 401/403 otherwise.
 */
export async function requireAdmin(
  request: Request,
  { db, adminToken, adminEmails }: AuthDeps,
): Promise<AdminAccess> {
  const authorization = request.headers.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    const configured = adminToken && adminToken.length >= MIN_ADMIN_TOKEN_LENGTH;
    if (match && configured && (await timingSafeEqual(match[1].trim(), adminToken)))
      return { via: "token", user: null };
    throw new HttpError(401, "invalid_token", "Invalid admin token");
  }

  const user = await getSessionUser(request, db);
  if (!user) throw new HttpError(401, "login_required", "Sign in to continue");
  if (!isAdmin(user, adminEmails)) throw new HttpError(403, "forbidden", "Admins only");
  return { via: "session", user };
}

/** GET /api/me */
export function handleMe(request: Request, deps: AuthDeps): Promise<Response> {
  return respond(async () => {
    const user = await getSessionUser(request, deps.db);
    return json(
      {
        user: user
          ? {
              name: user.name,
              email: user.email,
              avatar: user.avatarUrl,
              isAdmin: isAdmin(user, deps.adminEmails),
            }
          : null,
      },
      { headers: { ...NO_STORE, vary: "cookie" } },
    );
  });
}
