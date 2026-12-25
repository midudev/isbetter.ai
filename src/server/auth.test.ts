import { beforeEach, describe, expect, it } from "bun:test";
import {
  SESSION_TTL_SEC,
  createSession,
  destroySession,
  getSessionUser,
  handleMe,
  isAdmin,
  readCookie,
  requireAdmin,
  sha256Hex,
  timingSafeEqual,
  upsertGoogleUser,
} from "./auth";
import { HttpError } from "./http";
import { createMemoryD1, type MemoryD1 } from "./testing/fakes";
import { ADMIN_TOKEN, seedUser } from "./testing/fixtures";

let db: MemoryD1;

beforeEach(async () => {
  db = await createMemoryD1();
});

const requestWith = (headers: Record<string, string> = {}) =>
  new Request("https://isbetter.test/api/me", { headers });

describe("sessions", () => {
  it("creates a hashed session and resolves the user from the cookie", async () => {
    const user = await upsertGoogleUser(db, {
      sub: "google-1",
      email: "Ada@Example.com",
      name: "Ada",
      picture: "https://lh3.googleusercontent.com/a/ada",
    });
    const now = Date.now();
    const session = await createSession(db, user.id, now);

    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.expiresAt).toBe(now + SESSION_TTL_SEC * 1000);
    expect(session.cookie).toBe(
      `ib_session=${session.token}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`,
    );

    const rows = db.query<{ id: string }>("SELECT id FROM sessions");
    expect(rows).toEqual([{ id: await sha256Hex(session.token) }]);
    expect(JSON.stringify(rows)).not.toContain(session.token);

    const resolved = await getSessionUser(
      requestWith({ cookie: `theme=dark; ib_session=${session.token}; other=1` }),
      db,
    );
    expect(resolved).toEqual({
      id: user.id,
      email: "ada@example.com",
      name: "Ada",
      avatarUrl: "https://lh3.googleusercontent.com/a/ada",
    });
  });

  it("ignores missing, malformed, unknown and expired sessions", async () => {
    const { user } = await seedUser(db, "bob");
    const expired = await createSession(db, user.id, 1_000);

    expect(await getSessionUser(requestWith(), db)).toBeNull();
    expect(await getSessionUser(requestWith({ cookie: "ib_session=nope" }), db)).toBeNull();
    expect(
      await getSessionUser(requestWith({ cookie: `ib_session=${"a".repeat(43)}` }), db),
    ).toBeNull();
    expect(
      await getSessionUser(requestWith({ cookie: `ib_session=${expired.token}` }), db),
    ).toBeNull();
  });

  it("destroys the session and returns a clearing cookie", async () => {
    const { cookie } = await seedUser(db, "carol");
    const request = requestWith({ cookie });
    expect(await getSessionUser(request, db)).not.toBeNull();

    const clearing = await destroySession(request, db);
    expect(clearing).toContain("ib_session=;");
    expect(clearing).toContain("Max-Age=0");
    expect(await getSessionUser(request, db)).toBeNull();
  });

  it("reads cookies by exact name", () => {
    const request = requestWith({ cookie: "xib_session=1; ib_session=abc" });
    expect(readCookie(request, "ib_session")).toBe("abc");
    expect(readCookie(requestWith(), "ib_session")).toBeNull();
  });
});

describe("upsertGoogleUser", () => {
  it("creates once, then refreshes the profile by Google subject", async () => {
    const created = await upsertGoogleUser(db, { sub: "s1", email: "dan@example.com", name: "Dan" });
    const updated = await upsertGoogleUser(db, {
      sub: "s1",
      email: "DAN.new@example.com",
      name: "Daniel",
      picture: "javascript:alert(1)",
    });

    expect(updated.id).toBe(created.id);
    expect(db.query("SELECT email, name, avatar_url FROM users")).toEqual([
      { email: "dan.new@example.com", name: "Daniel", avatar_url: null },
    ]);
  });

  it("links an existing account with the same email, refuses a different subject", async () => {
    await db
      .prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'eve@example.com', 1)")
      .run();
    const linked = await upsertGoogleUser(db, { sub: "s-eve", email: "eve@example.com" });
    expect(linked.id).toBe("u1");
    expect(db.query("SELECT google_sub FROM users WHERE id = 'u1'")).toEqual([
      { google_sub: "s-eve" },
    ]);

    await expect(
      upsertGoogleUser(db, { sub: "s-other", email: "EVE@example.com" }),
    ).rejects.toMatchObject({ status: 409, code: "account_conflict" });
  });

  it("validates the profile", async () => {
    await expect(upsertGoogleUser(db, { sub: "", email: "a@b.co" })).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(upsertGoogleUser(db, { sub: "x", email: "not-an-email" })).rejects.toMatchObject(
      { status: 400 },
    );
  });
});

describe("admin", () => {
  it("matches ADMIN_EMAILS case-insensitively", () => {
    const emails = " Owner@Example.com, ops@example.com ,";
    expect(isAdmin({ email: "owner@example.com" }, emails)).toBe(true);
    expect(isAdmin({ email: "OPS@EXAMPLE.COM" }, emails)).toBe(true);
    expect(isAdmin({ email: "someone@example.com" }, emails)).toBe(false);
    expect(isAdmin(null, emails)).toBe(false);
    expect(isAdmin({ email: "owner@example.com" }, undefined)).toBe(false);
  });

  it("compares secrets in constant time", async () => {
    expect(await timingSafeEqual("abc", "abc")).toBe(true);
    expect(await timingSafeEqual("abc", "abd")).toBe(false);
    expect(await timingSafeEqual("abc", "abcd")).toBe(false);
  });

  it("accepts the bearer token or an admin session", async () => {
    const deps = { db, adminToken: ADMIN_TOKEN, adminEmails: "owner@example.com" };

    await expect(
      requireAdmin(requestWith({ authorization: `Bearer ${ADMIN_TOKEN}` }), deps),
    ).resolves.toEqual({ via: "token", user: null });
    await expect(
      requireAdmin(requestWith({ authorization: "Bearer wrong" }), deps),
    ).rejects.toMatchObject({ status: 401, code: "invalid_token" });

    const owner = await seedUser(db, "owner");
    await expect(requireAdmin(requestWith({ cookie: owner.cookie }), deps)).resolves.toMatchObject({
      via: "session",
      user: { email: "owner@example.com" },
    });

    const visitor = await seedUser(db, "visitor");
    await expect(requireAdmin(requestWith({ cookie: visitor.cookie }), deps)).rejects.toMatchObject(
      { status: 403 },
    );
    await expect(requireAdmin(requestWith(), deps)).rejects.toMatchObject({
      status: 401,
      code: "login_required",
    });
  });

  it("disables the bearer path when ADMIN_TOKEN is missing or too short", async () => {
    for (const adminToken of [undefined, "short-token"]) {
      await expect(
        requireAdmin(requestWith({ authorization: `Bearer ${adminToken}` }), { db, adminToken }),
      ).rejects.toMatchObject({ status: 401 });
    }
  });
});

describe("GET /api/me", () => {
  it("returns null without a session and the profile with one", async () => {
    const anonymous = await handleMe(requestWith(), { db });
    expect(anonymous.status).toBe(200);
    expect(anonymous.headers.get("cache-control")).toBe("no-store");
    expect(await anonymous.json()).toEqual({ user: null });

    const { cookie } = await seedUser(db, "owner");
    const response = await handleMe(requestWith({ cookie }), {
      db,
      adminEmails: "OWNER@example.com",
    });
    expect(await response.json()).toEqual({
      user: { name: "owner", email: "owner@example.com", avatar: null, isAdmin: true },
    });
  });
});
