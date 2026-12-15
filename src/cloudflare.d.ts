declare module "cloudflare:workers" {
  export const env: {
    BATTLES_DB: import("./server/db").Database;
    RATE_LIMIT_KV: import("./server/rate-limit").RateLimitStore;
    AI: import("./server/code-security-types").AiBinding;
    /** R2 bucket with recorded run payloads (runs/{runId}.json). */
    RECORDINGS: import("./server/recordings").RecordingsBucket;
    /** Encrypts blind duel tokens. Duels are disabled until it is set (≥32 chars). */
    DUEL_SECRET?: string;
    /** Bearer token for the batch recording script (≥32 chars). */
    ADMIN_TOKEN?: string;
    /** Comma-separated admin emails (case-insensitive). */
    ADMIN_EMAILS?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
  };
}
