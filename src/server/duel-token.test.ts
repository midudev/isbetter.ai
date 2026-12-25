import { describe, expect, it } from "bun:test";
import {
  isDuelSecretConfigured,
  openDuelToken,
  sealDuelToken,
  type DuelTokenPayload,
} from "./duel-token";
import { DUEL_SECRET } from "./testing/fixtures";

const payload: DuelTokenPayload = {
  promptId: "8b0c5a52-6c0e-4b8e-9d55-5c1f0d7d3c11",
  leftRunId: "0f7f5f1e-1d4c-4c73-8f53-9f0a8f3f6a21",
  rightRunId: "c3b1f0a4-2e7d-4c2e-a5b8-7c6d5e4f3a22",
  exp: 10_000,
};

function decodeBase64Url(token: string): string {
  return atob(token.replace(/-/g, "+").replace(/_/g, "/"));
}

describe("duel tokens", () => {
  it("round-trips the pair", async () => {
    const token = await sealDuelToken(payload, DUEL_SECRET);
    expect(await openDuelToken(token, DUEL_SECRET, 5_000)).toEqual({ ok: true, payload });
  });

  it("is opaque: run and prompt ids are not readable", async () => {
    const token = await sealDuelToken(payload, DUEL_SECRET);
    const decoded = decodeBase64Url(token);
    for (const id of [payload.promptId, payload.leftRunId, payload.rightRunId]) {
      expect(token).not.toContain(id);
      expect(decoded).not.toContain(id);
      expect(decoded).not.toContain(id.slice(0, 8));
    }
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("uses a fresh IV every time", async () => {
    const first = await sealDuelToken(payload, DUEL_SECRET);
    const second = await sealDuelToken(payload, DUEL_SECRET);
    expect(first).not.toBe(second);
  });

  it("rejects expired, tampered, foreign and garbage tokens", async () => {
    const token = await sealDuelToken(payload, DUEL_SECRET);
    expect(await openDuelToken(token, DUEL_SECRET, 10_000)).toEqual({ ok: false, reason: "expired" });

    const flipped = token.slice(0, 20) + (token[20] === "A" ? "B" : "A") + token.slice(21);
    expect(await openDuelToken(flipped, DUEL_SECRET, 0)).toEqual({ ok: false, reason: "invalid" });
    expect(await openDuelToken(token, `${DUEL_SECRET}-other`, 0)).toEqual({
      ok: false,
      reason: "invalid",
    });
    for (const garbage of ["", "not a token", "AAAA", "a".repeat(5_000)])
      expect(await openDuelToken(garbage, DUEL_SECRET, 0)).toEqual({ ok: false, reason: "invalid" });
  });

  it("requires a long enough secret", () => {
    expect(isDuelSecretConfigured(DUEL_SECRET)).toBe(true);
    expect(isDuelSecretConfigured("short")).toBe(false);
    expect(isDuelSecretConfigured(undefined)).toBe(false);
  });
});
