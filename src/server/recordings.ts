/** R2 storage for recorded run payloads: runs/{runId}.json. */

import {
  MAX_METRIC_SAMPLES,
  downsampleMetricSamples,
  type MetricSample,
} from "../scripts/metrics";
import { byteLength, isRecord } from "./http";

export const RUN_OUTPUT_SCHEMA_VERSION = 1;

export interface RunOutput {
  schemaVersion: typeof RUN_OUTPUT_SCHEMA_VERSION;
  raw: string;
  code: string;
  metrics: MetricSample[];
}

/** The subset of the R2 bucket binding used here (satisfied by `env.RECORDINGS`). */
export interface RecordingsBucket {
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  delete(key: string): Promise<void>;
}

export const runOutputKey = (runId: string) => `runs/${runId}.json`;

export function toRunOutput(
  raw: string,
  code: string,
  metrics: MetricSample[],
): RunOutput {
  return {
    schemaVersion: RUN_OUTPUT_SCHEMA_VERSION,
    raw,
    code,
    metrics: downsampleMetricSamples(metrics, MAX_METRIC_SAMPLES),
  };
}

/** Stores the payload and returns its size in bytes. */
export async function putRunOutput(
  bucket: RecordingsBucket,
  key: string,
  output: RunOutput,
): Promise<number> {
  const body = JSON.stringify(output);
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  return byteLength(body);
}

const isMetricSample = (value: unknown): value is MetricSample =>
  isRecord(value) &&
  typeof value.tMs === "number" &&
  typeof value.completionTokens === "number" &&
  typeof value.cost === "number";

export function parseRunOutput(value: unknown): RunOutput {
  if (
    !isRecord(value) ||
    value.schemaVersion !== RUN_OUTPUT_SCHEMA_VERSION ||
    typeof value.raw !== "string" ||
    typeof value.code !== "string"
  )
    throw new Error("Stored run output is invalid");
  return {
    schemaVersion: RUN_OUTPUT_SCHEMA_VERSION,
    raw: value.raw,
    code: value.code,
    metrics: Array.isArray(value.metrics)
      ? value.metrics.filter(isMetricSample).map((sample) => ({
          tMs: sample.tMs,
          completionTokens: sample.completionTokens,
          cost: sample.cost,
          costKnown: sample.costKnown === true,
          estimated: sample.estimated === true,
        }))
      : [],
  };
}

/** Returns the stored payload, or null when the object is missing. */
export async function getRunOutput(
  bucket: RecordingsBucket,
  key: string,
): Promise<RunOutput | null> {
  const object = await bucket.get(key);
  if (!object) return null;
  return parseRunOutput(JSON.parse(await object.text()));
}
