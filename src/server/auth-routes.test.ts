import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getSessionUser } from "./auth";
import {
  DEV_USER,
  handleDevLogin,
  handleLogout,
  isCrossOrigin,
  returnLocation,
  safeReturnTo,
} from "./auth-routes";
import { createMemoryD1, type MemoryD1 } from "./testing/fakes";
import { seedUser } from "./testing/fixtures";

let db: MemoryD1;

beforeEach(async () => {
  db = await createMemoryD1();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "https://isbetter.test";

const sessionCookieFrom = (response: Response) =>
  response.headers.getSetCookie().find((cookie) => cookie.startsWith("ib_session="));

describe("safeReturnTo", () => {
  it("keeps same-site paths with query and hash", () => {
    for (const path of ["/", "/battles/abc", "/leaderboard?scope=text#top", "/a/b%2Fc"])
      expect(safeReturnTo(path)).toBe(path);
  });

  it("falls back to / for anything that could leave the site", () => {
    const unsafe = [
      undefined,
      null,
      42,
      "",
      "leaderboard",
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "javascript:alert(1)",
      `/${"a".repeat(512)}`,
    ];
    for (const value of unsafe) expect(safeReturnTo(value)).toBe("/");
    expect(safeReturnTo(`/${"a".repeat(511)}`)).toHaveLength(512);
  });

  it("builds the redirect target, replacing a stale auth_error", () => {
    expect(returnLocation("/battles?id=1#v")).toBe("/battles?id=1#v");
    expect(returnLocation("/battles?auth_error=failed&id=1", "cancelled")).toBe(
      "/battles?id=1&auth_error=cancelled",
    );
    expect(returnLocation("/?auth_error=failed")).toBe("/");
    expect(returnLocation("//evil.example", "failed")).toBe("/?auth_error=failed");
  });
});

describe("POST /auth/logout", () => {
  const logout = (headers: Record<string, string>, body?: string) =>
    new Request(`${ORIGIN}/auth/logout`, {
      method: "POST",
      headers: body === undefined ? headers : { "content-type": "application/x-www-form-urlencoded", ...headers },
      body,
    });

  it("destroys the session and 303s back to returnTo", async () => {
    const { cookie } = await seedUser(db, "ada");
    const request = logout({ cookie, origin: ORIGIN }, "returnTo=%2Fleaderboard%3Fscope%3Dtext");

    const response = await handleLogout(request, { db });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/leaderboard?scope=text");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(sessionCookieFrom(response)).toContain("Max-Age=0");
    expect(db.query("SELECT COUNT(*) AS n FROM sessions")).toEqual([{ n: 0 }]);
    expect(await getSessionUser(request, db)).toBeNull();
  });

  it("defaults to / without a form or with an unsafe returnTo", async () => {
    const plain = await handleLogout(logout({}), { db });
    expect(plain.status).toBe(303);
    expect(plain.headers.get("location")).toBe("/");

    const unsafe = await handleLogout(logout({}, "returnTo=%2F%2Fevil.example"), { db });
    expect(unsafe.headers.get("location")).toBe("/");
  });

  it("rejects cross-site posts", async () => {
    const { cookie } = await seedUser(db, "bob");
    for (const origin of ["https://evil.example", "null"]) {
      const response = await handleLogout(logout({ cookie, origin }, "returnTo=%2F"), { db });
      expect(response.status).toBe(403);
    }
    expect(db.query("SELECT COUNT(*) AS n FROM sessions")).toEqual([{ n: 1 }]);
    expect(isCrossOrigin(new Request(ORIGIN, { headers: { origin: ORIGIN } }))).toBe(false);
    expect(isCrossOrigin(new Request(ORIGIN))).toBe(false);
  });

  it("still clears the cookie when D1 fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { cookie } = await seedUser(db, "carol");
    db.failWhen = (query) => query.startsWith("DELETE FROM sessions");
    const response = await handleLogout(logout({ cookie }), { db });
    expect(response.status).toBe(303);
    expect(sessionCookieFrom(response)).toContain("Max-Age=0");
  });
});

describe("GET /auth/dev", () => {
  const devLogin = (query = "") => new Request(`${ORIGIN}/auth/dev${query}`);

  it("404s unless enabled", async () => {
    const response = await handleDevLogin(devLogin(), { db, enabled: false });
    expect(response.status).toBe(404);
    expect(db.query("SELECT COUNT(*) AS n FROM users")).toEqual([{ n: 0 }]);
  });

  it("signs in as the dev user (created once) and redirects", async () => {
    const first = await handleDevLogin(devLogin("?returnTo=%2Fvote"), { db, enabled: true });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/vote");
    const cookie = sessionCookieFrom(first)!;
    expect(cookie).toMatch(/^ib_session=[A-Za-z0-9_-]{43}; Path=\/;.*HttpOnly/);

    const second = await handleDevLogin(devLogin("?returnTo=https://evil.example"), {
      db,
      enabled: true,
    });
    expect(second.headers.get("location")).toBe("/");

    expect(db.query("SELECT email, name, google_sub FROM users")).toEqual([
      { email: DEV_USER.email, name: DEV_USER.name, google_sub: DEV_USER.sub },
    ]);
    const user = await getSessionUser(
      new Request(ORIGIN, { headers: { cookie: cookie.split(";")[0] } }),
      db,
    );
    expect(user).toMatchObject({ email: "dev@localhost", name: "Dev user" });
  });
});
