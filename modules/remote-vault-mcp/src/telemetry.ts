const DEFAULT_SERVICE_NAME = "aft-mcp-mac";
const DEFAULT_SOURCE = "local-mac";
const DEFAULT_ENVIRONMENT = "production";
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 2_000;
const METER_NAME = "cortexkit-aft-telemetry";
const METER_VERSION = "0.1.0";
const MAX_SERIES = 256;
const AGGREGATION_TEMPORALITY_CUMULATIVE = 2;
const AFT_DIAG_PATTERN = /\[AFT\s+E(\d+)\s+W(?:\d+|\?)/;

export type ToolCallStatus = "ok" | "error" | "denied";
export type TelemetryHarness = "aft" | "ck-fleet" | "mc";

export interface ToolCallMetricEvent {
  readonly tool: string;
  readonly status: ToolCallStatus;
  readonly durationMs: number;
  readonly harness: TelemetryHarness;
}

export interface DiagnosticErrorMetricEvent {
  readonly tool: string;
  readonly harness: TelemetryHarness;
  readonly errorCount: number;
}

export interface TelemetryEmitter {
  readonly enabled: boolean;
  recordToolCall(event: ToolCallMetricEvent): void;
  recordDiagnosticErrors(event: DiagnosticErrorMetricEvent): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface TelemetryOptions {
  readonly flushIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly onError?: (err: unknown) => void;
}

export class TelemetryExportError extends Error {
  readonly status: number;
  constructor(status: number, endpoint: string) {
    super(`OTLP metrics export failed with HTTP ${status} for ${endpoint}`);
    this.name = "TelemetryExportError";
    this.status = status;
  }
}

interface CounterBucket {
  readonly attributes: readonly { readonly key: string; readonly value: { readonly stringValue: string } }[];
  value: number;
}

interface SumMetricSpec {
  readonly name: string;
  readonly unit: "1" | "ms";
  readonly buckets: Map<string, CounterBucket>;
  readonly kind: "int" | "double";
}

function toOtlpAttrs(record: Readonly<Record<string, string>>) {
  return Object.entries(record).map(([key, stringValue]) => ({ key, value: { stringValue } }));
}

function parseKeyValuePairs(raw: string | undefined, decode: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw) return result;
  for (const part of raw.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    if (!decode) { result[key] = rawVal; continue; }
    try { result[key] = decodeURIComponent(rawVal); }
    catch (err) {
      if (err instanceof URIError) result[key] = rawVal;
      else throw err;
    }
  }
  return result;
}

function resolveMetricsEndpoint(env: Readonly<Record<string, string | undefined>>): string | null {
  const explicitMetrics = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim();
  if (explicitMetrics) return explicitMetrics;
  const base = (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? env.AFT_OTEL_ENDPOINT)?.trim();
  if (!base) return null;
  const normalized = base.replace(/\/+$/, "");
  return normalized.endsWith("/v1/metrics") ? normalized : `${normalized}/v1/metrics`;
}

function parseIntervalMs(env: Readonly<Record<string, string | undefined>>, override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) return override;
  const parsed = Number.parseInt(env.AFT_OTEL_METRICS_INTERVAL ?? env.OTEL_METRIC_EXPORT_INTERVAL ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_FLUSH_INTERVAL_MS;
}

function isTelemetryEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== "true" &&
    env.AFT_ENABLE_TELEMETRY?.trim() !== "0" &&
    env.AFT_TELEMETRY?.trim() !== "0"
  );
}

export function parseAftDiagnosticErrors(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const text = "text" in item && typeof item.text === "string" ? item.text : "";
    const match = AFT_DIAG_PATTERN.exec(text);
    if (match?.[1]) total += Number.parseInt(match[1], 10);
  }
  return total;
}

export async function withToolTelemetry<
  T extends { readonly content: readonly unknown[]; readonly isError?: boolean },
>(telemetry: TelemetryEmitter | undefined, tool: string, harness: TelemetryHarness, run: () => Promise<T>): Promise<T> {
  if (!telemetry?.enabled) return run();
  const startedAt = performance.now();
  try {
    const result = await run();
    telemetry.recordToolCall({ tool, status: result.isError ? "error" : "ok", durationMs: performance.now() - startedAt, harness });
    return result;
  } catch (err) {
    telemetry.recordToolCall({ tool, status: "error", durationMs: performance.now() - startedAt, harness });
    throw err;
  }
}

const NOOP_TELEMETRY: TelemetryEmitter = {
  enabled: false,
  recordToolCall() {},
  recordDiagnosticErrors() {},
  async flush() {},
  async shutdown() {},
};

const nowUnixNano = (): string => (BigInt(Date.now()) * 1_000_000n).toString();

function incrementBucket(map: Map<string, CounterBucket>, attrs: Readonly<Record<string, string>>, delta: number): void {
  const key = Object.values(attrs).join("|");
  const existing = map.get(key);
  if (existing) { existing.value += delta; return; }
  if (map.size < MAX_SERIES) map.set(key, { attributes: toOtlpAttrs(attrs), value: delta });
}

function buildSumMetric(spec: SumMetricSpec, startNano: string, endNano: string) {
  return {
    name: spec.name,
    unit: spec.unit,
    sum: {
      aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
      isMonotonic: true,
      dataPoints: Array.from(spec.buckets.values(), (bucket) => ({
        attributes: bucket.attributes,
        startTimeUnixNano: startNano,
        timeUnixNano: endNano,
        ...(spec.kind === "int" ? { asInt: String(Math.round(bucket.value)) } : { asDouble: bucket.value }),
      })),
    },
  };
}

export function createTelemetryFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: TelemetryOptions = {}
): TelemetryEmitter {
  if (!isTelemetryEnabled(env)) return NOOP_TELEMETRY;
  const endpoint = resolveMetricsEndpoint(env);
  if (!endpoint) return NOOP_TELEMETRY;

  const rawAttrs = parseKeyValuePairs(env.OTEL_RESOURCE_ATTRIBUTES ?? env.AFT_RESOURCE_ATTRIBUTES, false);
  const resourceAttributes = toOtlpAttrs({
    "deployment.environment": DEFAULT_ENVIRONMENT,
    source: DEFAULT_SOURCE,
    ...rawAttrs,
    "service.name": env.OTEL_SERVICE_NAME?.trim() || rawAttrs["service.name"] || DEFAULT_SERVICE_NAME,
  });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...parseKeyValuePairs(env.OTEL_EXPORTER_OTLP_HEADERS, true),
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const flushIntervalMs = parseIntervalMs(env, options.flushIntervalMs);
  const startNano = nowUnixNano();

  const callCounts = new Map<string, CounterBucket>();
  const callDurations = new Map<string, CounterBucket>();
  const diagErrors = new Map<string, CounterBucket>();
  const series: readonly SumMetricSpec[] = [
    { name: "aft_tool_calls_total", unit: "1", buckets: callCounts, kind: "int" },
    { name: "aft_tool_call_duration_ms_total", unit: "ms", buckets: callDurations, kind: "double" },
    { name: "aft_diagnostics_errors_total", unit: "1", buckets: diagErrors, kind: "int" },
  ];
  let dirty = false;
  let activeFlush: Promise<void> | null = null;
  let closed = false;

  const sendPayload = async (): Promise<void> => {
    if (!dirty) return;
    dirty = false;
    const endNano = nowUnixNano();
    const metrics = series.filter((s) => s.buckets.size > 0).map((s) => buildSumMetric(s, startNano, endNano));
    if (metrics.length === 0) return;
    const payload = {
      resourceMetrics: [{
        resource: { attributes: resourceAttributes },
        scopeMetrics: [{ scope: { name: METER_NAME, version: METER_VERSION }, metrics }],
      }],
    };
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new TelemetryExportError(response.status, endpoint);
    } catch (err) {
      dirty = true;
      if (options.onError) options.onError(err);
      else if (!(err instanceof Error)) throw err;
    }
  };

  const flush = async (): Promise<void> => {
    if (activeFlush) return activeFlush;
    activeFlush = sendPayload().finally(() => { activeFlush = null; });
    return activeFlush;
  };

  const timer = setInterval(() => { if (!closed && dirty) void flush(); }, flushIntervalMs);
  timer.unref?.();

  return {
    enabled: true,
    recordToolCall(event) {
      if (closed) return;
      const attrs = { harness: event.harness, tool: event.tool, status: event.status };
      incrementBucket(callCounts, attrs, 1);
      incrementBucket(callDurations, attrs, Math.max(0, event.durationMs));
      dirty = true;
    },
    recordDiagnosticErrors(event) {
      if (closed || event.errorCount <= 0) return;
      incrementBucket(diagErrors, { harness: event.harness, tool: event.tool }, event.errorCount);
      dirty = true;
    },
    flush,
    async shutdown() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await flush();
    },
  };
}
