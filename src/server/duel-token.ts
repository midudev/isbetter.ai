/**
 * Opaque duel tokens: AES-GCM(256) over `{promptId, leftRunId, rightRunId, exp}`
 * with a key derived from DUEL_SECRET via HKDF-SHA-256. Run ids must never be
 * readable by the client — the public gallery maps run ids to models, so a
 * readable token would break blind voting.
 */

import { isRecord } from "./http";

export const DUEL_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
/** Shorter secrets are treated as "not configured". */
export const MIN_DUEL_SECRET_LENGTH = 32;

const TOKEN_VERSION = 1;
const IV_BYTES = 12;
const MAX_TOKEN_LENGTH = 2048;
const encoder = new TextEncoder();
const AAD = encoder.encode("isbetter.ai/duel-token/v1");

export interface DuelTokenPayload {
  promptId: string;
  leftRunId: string;
  rightRunId: string;
  /** Expiry, epoch ms. */
  exp: number;
}

export type OpenedDuelToken =
  | { ok: true; payload: DuelTokenPayload }
  | { ok: false; reason: "invalid" | "expired" };

export const isDuelSecretConfigured = (secret: string | null | undefined): secret is string =>
  typeof secret === "string" && secret.length >= MIN_DUEL_SECRET_LENGTH;

const keys = new Map<string, Promise<CryptoKey>>();

function deriveKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
      .then((material) =>
        crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: encoder.encode("isbetter.ai duel token salt"),
            info: encoder.encode("duel-token-aes-gcm-v1"),
          },
          material,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      );
    keys.set(secret, key);
  }
  return key;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

export async function sealDuelToken(payload: DuelTokenPayload, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(
    JSON.stringify({ p: payload.promptId, l: payload.leftRunId, r: payload.rightRunId, e: payload.exp }),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: AAD },
      await deriveKey(secret),
      plaintext,
    ),
  );
  const token = new Uint8Array(1 + IV_BYTES + ciphertext.byteLength);
  token[0] = TOKEN_VERSION;
  token.set(iv, 1);
  token.set(ciphertext, 1 + IV_BYTES);
  return toBase64Url(token);
}

export async function openDuelToken(
  token: string,
  secret: string,
  now = Date.now(),
): Promise<OpenedDuelToken> {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "invalid" };
  const bytes = fromBase64Url(token);
  if (!bytes || bytes.byteLength <= 1 + IV_BYTES + 16 || bytes[0] !== TOKEN_VERSION)
    return { ok: false, reason: "invalid" };

  let decoded: unknown;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(1, 1 + IV_BYTES), additionalData: AAD },
      await deriveKey(secret),
      bytes.slice(1 + IV_BYTES),
    );
    decoded = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return { ok: false, reason: "invalid" };
  }

  if (
    !isRecord(decoded) ||
    typeof decoded.p !== "string" ||
    typeof decoded.l !== "string" ||
    typeof decoded.r !== "string" ||
    typeof decoded.e !== "number"
  )
    return { ok: false, reason: "invalid" };
  if (decoded.e <= now) return { ok: false, reason: "expired" };
  return {
    ok: true,
    payload: { promptId: decoded.p, leftRunId: decoded.l, rightRunId: decoded.r, exp: decoded.e },
  };
}
