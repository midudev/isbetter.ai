import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getSessionUser } from "./auth";
import {
  GOOGLE_TOKEN_URL,
  OAUTH_COOKIE_TTL_SEC,
  buildAuthorizationUrl,
  codeChallengeS256,
  decodeJwtPayload,
  decodeOAuthCookie,
  encodeOAuthCookie,
  generateCodeVerifier,
  generateState,
  handleGoogleCallback,
  handleGoogleStart,
  verifyGoogleClaims,
  type FetchLike,
  type OAuthCookieData,
} from "./google-oauth";
import { createMemoryD1, type MemoryD1 } from "./testing/fakes";

const ORIGIN = "https://isbetter.test";
const CLIENT_ID = "client-123.apps.googleusercontent.com";
const CLIENT_SECRET = "client-secret";
const NOW = 1_800_000_000_000;

let db: MemoryD1;

beforeEach(async () => {
  db = await createMemoryD1();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const toBase64Url = (value: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(value)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const jwt = (payload: Record<string, unknown>) =>
  `${toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${toBase64Url(JSON.stringify(payload))}.signature`;

const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: "https://accounts.google.com",
  aud: CLIENT_ID,
  azp: CLIENT_ID,
  sub: "google-sub-1",
  email: "Ada@Example.com",
  email_verified: true,
  name: "Ada Lovelace",
  picture: "https://lh3.googleusercontent.com/a/ada",
  iat: NOW / 1000 - 10,
  exp: NOW / 1000 + 3_600,
  ...overrides,
});

const cookieValue = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`));

describe("state, PKCE and the flow cookie", () => {
  it("generates 43-char base64url tokens", () => {
    const values = new Set([generateState(), generateState(), generateCodeVerifier()]);
    expect(values.size).toBe(3);
    for (const value of values) expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("computes the S256 challenge (RFC 7636 appendix B)", async () => {
    expect(await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("round-trips the cookie and rejects tampered or expired values", () => {
    const data: OAuthCookieData = {
      state: generateState(),
      verifier: generateCodeVerifier(),
      returnTo: "/leaderboard?scope=text",
      expiresAt: NOW + 1_000,
    };
    const encoded = encodeOAuthCookie(data);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeOAuthCookie(encoded, NOW)).toEqual(data);

    expect(decodeOAuthCookie(encoded, NOW + 1_000)).toBeNull();
    expect(decodeOAuthCookie(null, NOW)).toBeNull();
    expect(decodeOAuthCookie("not base64!", NOW)).toBeNull();
    expect(decodeOAuthCookie(toBase64Url("[]"), NOW)).toBeNull();
    expect(decodeOAuthCookie(encodeOAuthCookie({ ...data, state: "short" }), NOW)).toBeNull();
    // An unsafe returnTo is neutralised rather than trusted.
    expect(
      decodeOAuthCookie(encodeOAuthCookie({ ...data, returnTo: "//evil.example" }), NOW)?.returnTo,
    ).toBe("/");
  });

  it("builds the Google authorization URL", () => {
    const url = new URL(
      buildAuthorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: `${ORIGIN}/auth/google/callback`,
        state: "s",
        codeChallenge: "c",
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state: "s",
      code_challenge: "c",
      code_challenge_method: "S256",
      prompt: "select_account",
    });
  });
});

describe("id_token claims", () => {
  const verify = (overrides: Record<string, unknown>) =>
    verifyGoogleClaims(claims(overrides), { clientId: CLIENT_ID, now: NOW });

  it("accepts both issuer spellings and extracts the profile", () => {
    for (const iss of ["accounts.google.com", "https://accounts.google.com"])
      expect(verify({ iss })).toEqual({
        profile: {
          sub: "google-sub-1",
          email: "Ada@Example.com",
          name: "Ada Lovelace",
          picture: "https://lh3.googleusercontent.com/a/ada",
        },
        emailVerified: true,
      });
    expect(verify({ email_verified: "true" }).emailVerified).toBe(true);
    expect(verify({ email_verified: false }).emailVerified).toBe(false);
    expect(verify({ email_verified: undefined }).emailVerified).toBe(false);
    expect(verify({ aud: [CLIENT_ID, "other"] }).profile.sub).toBe("google-sub-1");
  });

  it("rejects the wrong issuer, audience, azp, expiry or missing identity", () => {
    const invalid = [
      { iss: "https://evil.example" },
      { iss: undefined },
      { aud: "other-client" },
      { aud: ["other", CLIENT_ID], azp: "other" },
      { exp: NOW / 1000 },
      { exp: "9999999999" },
      { sub: "" },
      { email: undefined },
    ];
    for (const overrides of invalid)
      expect(() => verify(overrides)).toThrow(expect.objectContaining({ code: "failed" }));
  });

  it("decodes JWT payloads and rejects malformed tokens", () => {
    expect(decodeJwtPayload(jwt({ sub: "x" }))).toEqual({ sub: "x" });
    for (const token of ["", "a.b", "a..c", `a.${toBase64Url("nope")}.c`, `a.${toBase64Url("1")}.c`])
      expect(() => decodeJwtPayload(token)).toThrow(expect.objectContaining({ code: "failed" }));
  });
});

describe("GET /auth/google", () => {
  it("503s when Google is not configured", async () => {
    const response = await handleGoogleStart(new Request(`${ORIGIN}/auth/google`), {
      clientId: CLIENT_ID,
      clientSecret: "",
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).not.toContain("/auth/dev");

    const dev = await handleGoogleStart(new Request(`${ORIGIN}/auth/google`), { devHint: true });
    expect(await dev.text()).toContain("/auth/dev");
  });

  it("stores state + verifier in a cookie and redirects to Google with PKCE", async () => {
    const response = await handleGoogleStart(
      new Request(`${ORIGIN}/auth/google?returnTo=%2Fbattles%2Fx%3Fa%3D1`),
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      NOW,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const cookie = cookieValue(response, "ib_oauth")!;
    expect(cookie).toContain(`Max-Age=${OAUTH_COOKIE_TTL_SEC}`);
    expect(cookie).toContain("Path=/auth;");
    expect(cookie).toContain("HttpOnly; Secure; SameSite=Lax");
    const stored = decodeOAuthCookie(cookie.split(";")[0].slice("ib_oauth=".length), NOW)!;
    expect(stored).toMatchObject({
      returnTo: "/battles/x?a=1",
      expiresAt: NOW + OAUTH_COOKIE_TTL_SEC * 1000,
    });

    const location = new URL(response.headers.get("location")!);
    expect(location.hostname).toBe("accounts.google.com");
    expect(location.searchParams.get("state")).toBe(stored.state);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
    expect(location.searchParams.get("code_challenge")).toBe(
      await codeChallengeS256(stored.verifier),
    );
  });

  it("drops an unsafe returnTo", async () => {
    const response = await handleGoogleStart(
      new Request(`${ORIGIN}/auth/google?returnTo=%2F%2Fevil.example`),
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      NOW,
    );
    const cookie = cookieValue(response, "ib_oauth")!.split(";")[0].slice("ib_oauth=".length);
    expect(decodeOAuthCookie(cookie, NOW)?.returnTo).toBe("/");
  });
});

describe("GET /auth/google/callback", () => {
  const flow: OAuthCookieData = {
    state: "S".repeat(43),
    verifier: "V".repeat(43),
    returnTo: "/battles/x?auth_error=failed",
    expiresAt: NOW + 60_000,
  };

  function callback(
    query: Record<string, string>,
    { cookie = encodeOAuthCookie(flow) }: { cookie?: string | null } = {},
  ) {
    return new Request(`${ORIGIN}/auth/google/callback?${new URLSearchParams(query)}`, {
      headers: cookie ? { cookie: `theme=dark; ib_oauth=${cookie}` } : {},
    });
  }

  function tokenEndpoint(body: unknown, status = 200) {
    return vi.fn<FetchLike>(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  const run = (request: Request, fetch: FetchLike = tokenEndpoint({ id_token: jwt(claims()) })) =>
    handleGoogleCallback(
      request,
      { db, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch },
      NOW,
    );

  const expectFailure = (response: Response, code: string) => {
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/battles/x?auth_error=${code}`);
    expect(cookieValue(response, "ib_oauth")).toContain("Max-Age=0");
    expect(cookieValue(response, "ib_session")).toBeUndefined();
  };

  it("exchanges the code, creates the user + session and returns home", async () => {
    const fetch = tokenEndpoint({ id_token: jwt(claims()), access_token: "at" });
    const response = await run(callback({ state: flow.state, code: "auth-code" }), fetch);

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(GOOGLE_TOKEN_URL);
    expect(init?.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      grant_type: "authorization_code",
      code: "auth-code",
      code_verifier: flow.verifier,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: `${ORIGIN}/auth/google/callback`,
    });

    expect(response.status).toBe(302);
    // The stale auth_error from the earlier attempt is dropped.
    expect(response.headers.get("location")).toBe("/battles/x");
    expect(cookieValue(response, "ib_oauth")).toContain("Max-Age=0");
    const session = cookieValue(response, "ib_session")!;
    expect(session).toMatch(/^ib_session=[A-Za-z0-9_-]{43}; Path=\//);

    expect(db.query("SELECT email, name, google_sub FROM users")).toEqual([
      { email: "ada@example.com", name: "Ada Lovelace", google_sub: "google-sub-1" },
    ]);
    const user = await getSessionUser(
      new Request(ORIGIN, { headers: { cookie: session.split(";")[0] } }),
      db,
      NOW,
    );
    expect(user).toMatchObject({ email: "ada@example.com" });
  });

  it("maps a cancelled consent screen to auth_error=cancelled", async () => {
    const fetch = tokenEndpoint({});
    expectFailure(
      await run(callback({ state: flow.state, error: "access_denied" }), fetch),
      "cancelled",
    );
    expectFailure(await run(callback({ state: flow.state, error: "server_error" }), fetch), "failed");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails on a missing, expired or mismatched state", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = tokenEndpoint({ id_token: jwt(claims()) });

    const missing = await run(callback({ state: flow.state, code: "c" }, { cookie: null }), fetch);
    expect(missing.headers.get("location")).toBe("/?auth_error=failed");

    const expired = await run(
      callback(
        { state: flow.state, code: "c" },
        { cookie: encodeOAuthCookie({ ...flow, expiresAt: NOW }) },
      ),
      fetch,
    );
    expect(expired.headers.get("location")).toBe("/?auth_error=failed");

    expectFailure(await run(callback({ state: "x".repeat(43), code: "c" }), fetch), "failed");
    expectFailure(await run(callback({ code: "c" }), fetch), "failed");
    expectFailure(await run(callback({ state: flow.state }), fetch), "failed");
    expect(fetch).not.toHaveBeenCalled();
    expect(db.query("SELECT COUNT(*) AS n FROM users")).toEqual([{ n: 0 }]);
  });

  it("fails when the token endpoint or the id_token is rejected", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const request = () => callback({ state: flow.state, code: "c" });

    expectFailure(await run(request(), tokenEndpoint({ error: "invalid_grant" }, 400)), "failed");
    expectFailure(await run(request(), tokenEndpoint({ access_token: "only" })), "failed");
    expectFailure(
      await run(request(), vi.fn<FetchLike>(async () => new Response("<html>", { status: 200 }))),
      "failed",
    );
    expectFailure(
      await run(request(), vi.fn<FetchLike>(async () => Promise.reject(new Error("offline")))),
      "failed",
    );
    for (const overrides of [
      { aud: "someone-else" },
      { iss: "https://evil.example" },
      { exp: NOW / 1000 - 1 },
    ])
      expectFailure(
        await run(request(), tokenEndpoint({ id_token: jwt(claims(overrides)) })),
        "failed",
      );
    expect(db.query("SELECT COUNT(*) AS n FROM users")).toEqual([{ n: 0 }]);
  });

  it("requires a verified email", async () => {
    const response = await run(
      callback({ state: flow.state, code: "c" }),
      tokenEndpoint({ id_token: jwt(claims({ email_verified: false })) }),
    );
    expectFailure(response, "unverified_email");
    expect(db.query("SELECT COUNT(*) AS n FROM users")).toEqual([{ n: 0 }]);
  });

  it("reports an email already linked to another Google account", async () => {
    await db
      .prepare(
        "INSERT INTO users (id, email, google_sub, created_at) VALUES ('u1', 'ada@example.com', 'other-sub', 1)",
      )
      .run();
    const response = await run(callback({ state: flow.state, code: "c" }));
    expectFailure(response, "account_conflict");
  });

  it("fails closed when Google is not configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = tokenEndpoint({ id_token: jwt(claims()) });
    const response = await handleGoogleCallback(
      callback({ state: flow.state, code: "c" }),
      { db, clientId: CLIENT_ID, clientSecret: null, fetch },
      NOW,
    );
    expectFailure(response, "failed");
    expect(fetch).not.toHaveBeenCalled();
  });
});
