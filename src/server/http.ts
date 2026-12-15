/** JSON response helpers shared by the catalog, duel, vote and auth APIs. */

import type { RateLimitResult } from "./rate-limit";

export const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};

export const NO_STORE = { "cache-control": "no-store" };

export function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { ...JSON_HEADERS, ...init.headers },
  });
}

/**
 * An error that maps 1:1 to an API response: `{ error: code, message }`.
 * Domain modules throw it; handlers turn it into JSON via `errorResponse`.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string = code,
    readonly headers: HeadersInit = {},
  ) {
    super(message);
  }
}

export const badRequest = (message: string, code = "invalid_request") =>
  new HttpError(400, code, message);

export const notFound = (message = "Not found", code = "not_found") =>
  new HttpError(404, code, message);

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json(
      { error: error.code, message: error.message },
      { status: error.status, headers: { ...NO_STORE, ...error.headers } },
    );
  }
  console.error(error);
  return json(
    { error: "unavailable", message: "Temporarily unavailable. Try again shortly." },
    { status: 503, headers: NO_STORE },
  );
}

/** Runs a handler body and converts thrown errors into JSON responses. */
export async function respond(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    return errorResponse(error);
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Reads and parses a JSON body, enforcing content type and a size cap. */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
  { optional = false } = {},
): Promise<unknown> {
  const isJson = Boolean(
    request.headers.get("content-type")?.toLowerCase().includes("application/json"),
  );
  const unsupported = () =>
    new HttpError(415, "unsupported_media_type", "Expected application/json");
  if (!optional && !isJson) throw unsupported();

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > maxBytes)
    throw new HttpError(413, "payload_too_large", "Payload is too large");

  const body = await request.text();
  if (optional && body.trim() === "") return undefined;
  if (!isJson) throw unsupported();
  if (byteLength(body) > maxBytes)
    throw new HttpError(413, "payload_too_large", "Payload is too large");

  try {
    return JSON.parse(body);
  } catch {
    throw badRequest("Invalid JSON", "invalid_json");
  }
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    "ratelimit-limit": String(result.limit),
    "ratelimit-remaining": String(result.remaining),
    "ratelimit-reset": String(result.reset),
    ...(result.ok ? {} : { "retry-after": String(result.retryAfterSec) }),
  };
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);
