/**
 * The subset of the Cloudflare D1 API used by the server modules. Kept
 * structural so tests can pass an in-memory SQLite fake (see testing/fakes.ts)
 * and the real `env.BATTLES_DB` binding satisfies it as-is.
 */

export interface D1Meta {
  changes?: number;
  last_row_id?: number;
}

export interface D1RunResult {
  success: boolean;
  meta?: D1Meta;
}

export interface D1AllResult<T> extends D1RunResult {
  results: T[];
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
  run(): Promise<D1RunResult>;
}

export interface Database {
  prepare(query: string): D1Statement;
  /** Runs the statements sequentially inside one transaction. */
  batch(statements: D1Statement[]): Promise<D1RunResult[]>;
}

export async function allRows<T>(statement: D1Statement): Promise<T[]> {
  const result = await statement.all<T>();
  return result.results ?? [];
}

export const changes = (result: D1RunResult | undefined): number =>
  Number(result?.meta?.changes ?? 0);
