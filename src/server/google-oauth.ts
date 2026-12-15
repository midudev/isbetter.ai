/**
 * "Sign in with Google": OAuth 2.0 authorization code flow with PKCE (S256)
 * and a `state` bound to a short-lived HttpOnly cookie.
 *
 * The id_token is received directly from Google's token endpoint over TLS, so
 * (OIDC Core §3.1.3.7) its signature is not re-verified here; issuer, audience
 * and expiry still are, and only verified emails are accepted.
 */

import {
  base64Url,
  createSession,
  readCookie,
  timingSafeEqual,
  upsertGoogleUser,
  type GoogleProfile,
} from "./auth";
import {
  plainText,
  redirect,
  returnLocation,
  safeReturnTo,
  type AuthErrorCode,
} from "./auth-routes";
import type { Database } from "./db";
import { HttpError, isRecord } from "./http";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
export const GOOGLE_SCOPES = "openid email profile";
export const CALLBACK_PATH = "/auth/google/callback";

export const OAUTH_COOKIE = "ib_oauth";
export const OAUTH_COOKIE_TTL_SEC = 10 * 60;
const MAX_OAUTH_COOKIE_LENGTH = 2_048;
/** 32 random bytes, base64url: state and PKCE verifier (RFC 7636 allows 43–128). */
const RANDOM_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GoogleOAuthConfig {
  clientId?: string | null;
  clientSecret?: string | null;
}

export interface GoogleOAuthDeps extends GoogleOAuthConfig {
  db: Database;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: FetchLike;
}

/** A sign-in failure that maps to an `auth_error` code on the redirect. */
export class OAuthError extends Error {
  constructor(
    readonly code: AuthErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

const failed = (message: string) => new OAuthError("failed", message);

/* ------------------------------ state + PKCE ------------------------------ */

const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

export const generateState = randomToken;
export const generateCodeVerifier = randomToken;

/** BASE64URL(SHA-256(verifier)) — the S256 code challenge. */
export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export interface OAuthCookieData {
  state: string;
  verifier: string;
  returnTo: string;
  /** Epoch ms after which the callback rejects it (the cookie's Max-Age too). */
  expiresAt: number;
}

function base64UrlDecode(value: string): string {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export function encodeOAuthCookie(data: OAuthCookieData): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(data)));
}

/** Parses the cookie value; null when missing, malformed or expired. */
export function decodeOAuthCookie(
  value: string | null | undefined,
  now = Date.now(),
): OAuthCookieData | null {
  if (!value || value.length > MAX_OAUTH_COOKIE_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value))
    return null;
  let data: unknown;
  try {
    data = JSON.parse(base64UrlDecode(value));
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  const { state, verifier, returnTo, expiresAt } = data;
  if (typeof state !== "string" || !RANDOM_TOKEN_PATTERN.test(state)) return null;
  if (typeof verifier !== "string" || !RANDOM_TOKEN_PATTERN.test(verifier)) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now)
    return null;
  return { state, verifier, returnTo: safeReturnTo(returnTo), expiresAt };
}

/** `Set-Cookie` value for the flow cookie (only sent to /auth/*). */
export const oauthCookie = (value: string, maxAge: number) =>
  `${OAUTH_COOKIE}=${value}; Path=/auth; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/* ------------------------------- Google API ------------------------------- */

export const callbackUrl = (request: Request) => `${new URL(request.url).origin}${CALLBACK_PATH}`;

export function buildAuthorizationUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
}: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_URL}?${params}`;
}

/** Exchanges the authorization code; returns the raw id_token. */
export async function exchangeCode(
  {
    code,
    verifier,
    clientId,
    clientSecret,
    redirectUri,
  }: {
    code: string;
    verifier: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
  fetchImpl: FetchLike,
): Promise<string> {
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }).toString(),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = isRecord(body) && typeof body.error === "string" ? body.error : "";
    throw failed(`Token endpoint returned ${response.status} ${reason}`.trim());
  }
  if (!isRecord(body) || typeof body.id_token !== "string" || !body.id_token)
    throw failed("Token response has no id_token");
  return body.id_token;
}

/** Decodes a JWT payload without verifying the signature (see the module docs). */
export function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) throw failed("Malformed id_token");
  let payload: unknown;
  try {
    payload = JSON.parse(base64UrlDecode(parts[1]));
  } catch {
    throw failed("Malformed id_token payload");
  }
  if (!isRecord(payload)) throw failed("Malformed id_token payload");
  return payload;
}

export interface VerifiedGoogleIdentity {
  profile: GoogleProfile;
  emailVerified: boolean;
}

/** Checks iss / aud (+ azp) / exp and extracts the profile. */
export function verifyGoogleClaims(
  claims: Record<string, unknown>,
  { clientId, now = Date.now() }: { clientId: string; now?: number },
): VerifiedGoogleIdentity {
  if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.includes(claims.iss))
    throw failed("Unexpected id_token issuer");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(clientId)) throw failed("Unexpected id_token audience");
  if (audiences.length > 1 && claims.azp !== clientId)
    throw failed("Unexpected id_token authorized party");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now)
    throw failed("Expired id_token");
  if (typeof claims.sub !== "string" || !claims.sub) throw failed("id_token has no subject");
  if (typeof claims.email !== "string" || !claims.email) throw failed("id_token has no email");
  return {
    profile: {
      sub: claims.sub,
      email: claims.email,
      name: typeof claims.name === "string" ? claims.name : null,
      picture: typeof claims.picture === "string" ? claims.picture : null,
    },
    // Google has sent both `true` and `"true"` over the years.
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
  };
}

/* -------------------------------- handlers -------------------------------- */

const configured = (config: GoogleOAuthConfig) =>
  Boolean(config.clientId?.trim() && config.clientSecret?.trim());

/** GET /auth/google?returnTo=/path */
export async function handleGoogleStart(
  request: Request,
  config: GoogleOAuthConfig & { devHint?: boolean },
  now = Date.now(),
): Promise<Response> {
  if (!configured(config)) {
    const hint = config.devHint
      ? "\nSet GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .dev.vars, or sign in locally at /auth/dev"
      : "";
    return plainText(`Google sign-in is not configured.${hint}\n`, 503);
  }
  const returnTo = safeReturnTo(new URL(request.url).searchParams.get("returnTo"));
  const state = generateState();
  const verifier = generateCodeVerifier();
  const location = buildAuthorizationUrl({
    clientId: config.clientId!.trim(),
    redirectUri: callbackUrl(request),
    state,
    codeChallenge: await codeChallengeS256(verifier),
  });
  const cookie = encodeOAuthCookie({
    state,
    verifier,
    returnTo,
    expiresAt: now + OAUTH_COOKIE_TTL_SEC * 1000,
  });
  return redirect(location, { cookies: [oauthCookie(cookie, OAUTH_COOKIE_TTL_SEC)] });
}

/** GET /auth/google/callback?state=&code= (or &error=) */
export async function handleGoogleCallback(
  request: Request,
  deps: GoogleOAuthDeps,
  now = Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  const stored = decodeOAuthCookie(readCookie(request, OAUTH_COOKIE), now);
  const returnTo = stored?.returnTo ?? "/";
  // The flow cookie is single-use: every outcome clears it.
  const clearFlow = oauthCookie("", 0);

  try {
    if (!configured(deps)) throw failed("Google sign-in is not configured");
    if (!stored) throw failed("Missing or expired sign-in state");
    if (!(await timingSafeEqual(url.searchParams.get("state") ?? "", stored.state)))
      throw failed("State mismatch");

    const error = url.searchParams.get("error");
    if (error)
      throw new OAuthError(error === "access_denied" ? "cancelled" : "failed", `Google: ${error}`);
    const code = url.searchParams.get("code");
    if (!code) throw failed("Missing authorization code");

    const clientId = deps.clientId!.trim();
    const idToken = await exchangeCode(
      {
        code,
        verifier: stored.verifier,
        clientId,
        clientSecret: deps.clientSecret!.trim(),
        redirectUri: callbackUrl(request),
      },
      deps.fetch ?? ((input, init) => fetch(input, init)),
    );
    const { profile, emailVerified } = verifyGoogleClaims(decodeJwtPayload(idToken), {
      clientId,
      now,
    });
    if (!emailVerified) throw new OAuthError("unverified_email", "Google email is not verified");

    let user;
    try {
      user = await upsertGoogleUser(deps.db, profile, now);
    } catch (error) {
      if (error instanceof HttpError && error.code === "account_conflict")
        throw new OAuthError("account_conflict", error.message);
      throw error;
    }
    const session = await createSession(deps.db, user.id, now);
    return redirect(returnLocation(returnTo), { cookies: [session.cookie, clearFlow] });
  } catch (error) {
    const code: AuthErrorCode = error instanceof OAuthError ? error.code : "failed";
    if (code === "failed") console.error("Google sign-in failed:", error);
    return redirect(returnLocation(returnTo, code), { cookies: [clearFlow] });
  }
}
