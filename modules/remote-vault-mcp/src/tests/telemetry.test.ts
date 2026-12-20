import { afterEach, describe, expect, test } from "bun:test";
import {
  createTelemetryFromEnv,
  parseAftDiagnosticErrors,
  withToolTelemetry,
  type TelemetryEmitter,
} from "../telemetry.js";

interface CapturedRequest {
  readonly path: string;
  readonly headers: Headers;
  readonly body: unknown;
}

interface TestCollector {
  readonly url: string;
  readonly requests: CapturedRequest[];
  stop(): void;
}

function startFakeCollector(status = 200): TestCollector {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body: unknown = await req.json();
      requests.push({
        path: url.pathname,
        headers: req.headers,
        body,
      });
      return new Response(null, { status });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop() {
      server.stop(true);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getResourceAttributes(payload: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(payload) || !Array.isArray(payload.resourceMetrics)) return out;
  const first = payload.resourceMetrics[0];
  if (!isRecord(first) || !isRecord(first.resource)) return out;
  const attrs = first.resource.attributes;
  if (!Array.isArray(attrs)) return out;
  for (const attr of attrs) {
    if (!isRecord(attr) || typeof attr.key !== "string" || !isRecord(attr.value)) continue;
    if (typeof attr.value.stringValue === "string") {
      out[attr.key] = attr.value.stringValue;
    }
  }
  return out;
}

function getMetrics(payload: unknown): Array<Record<string, unknown>> {
  if (!isRecord(payload) || !Array.isArray(payload.resourceMetrics)) return [];
  const first = payload.resourceMetrics[0];
  if (!isRecord(first) || !Array.isArray(first.scopeMetrics)) return [];
  const scope = first.scopeMetrics[0];
  if (!isRecord(scope) || !Array.isArray(scope.metrics)) return [];
  return scope.metrics.filter(isRecord);
}

describe("telemetry", () => {
  const collectors: TestCollector[] = [];
  const emitters: TelemetryEmitter[] = [];

  afterEach(async () => {
    for (const emitter of emitters.splice(0)) {
      await emitter.shutdown();
    }
    for (const collector of collectors.splice(0)) {
      collector.stop();
    }
  });

  test("returns disabled no-op emitter when no endpoint is configured", async () => {
    const emitter = createTelemetryFromEnv({});
    emitters.push(emitter);

    expect(emitter.enabled).toBe(false);
    emitter.recordToolCall({
      tool: "aft_read",
      status: "ok",
      durationMs: 12.5,
      harness: "aft",
    });
    await expect(emitter.flush()).resolves.toBeUndefined();
  });

  test("respects OTEL_SDK_DISABLED and AFT_ENABLE_TELEMETRY=0 even when endpoint is set", async () => {
    const collector = startFakeCollector();
    collectors.push(collector);

    const disabledByOtel = createTelemetryFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_SDK_DISABLED: "true",
    });
    const disabledByFlag = createTelemetryFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      AFT_ENABLE_TELEMETRY: "0",
    });
    emitters.push(disabledByOtel, disabledByFlag);

    expect(disabledByOtel.enabled).toBe(false);
    expect(disabledByFlag.enabled).toBe(false);

    disabledByOtel.recordToolCall({
      tool: "aft_read",
      status: "ok",
      durationMs: 5,
      harness: "aft",
    });
    await disabledByOtel.flush();
    expect(collector.requests).toHaveLength(0);
  });

  test("exports cumulative OTLP/HTTP JSON metrics with default mac resource attributes and headers", async () => {
    const collector = startFakeCollector();
    collectors.push(collector);

    const emitter = createTelemetryFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20tok,x-env=local",
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=dev,team=ucs",
      OTEL_SERVICE_NAME: "aft-mcp-mac",
    });
    emitters.push(emitter);

    expect(emitter.enabled).toBe(true);
    emitter.recordToolCall({
      tool: "aft_read",
      status: "ok",
      durationMs: 25,
      harness: "aft",
    });
    emitter.recordToolCall({
      tool: "aft_read",
      status: "ok",
      durationMs: 15,
      harness: "aft",
    });
    emitter.recordToolCall({
      tool: "aft_bash",
      status: "denied",
      durationMs: 2,
      harness: "aft",
    });
    emitter.recordDiagnosticErrors({
      tool: "aft_edit",
      harness: "aft",
      errorCount: 3,
    });

    await emitter.flush();

    expect(collector.requests).toHaveLength(1);
    const req = collector.requests[0];
    expect(req?.path).toBe("/v1/metrics");
    expect(req?.headers.get("content-type")).toContain("application/json");
    expect(req?.headers.get("authorization")).toBe("Bearer tok");
    expect(req?.headers.get("x-env")).toBe("local");

    const resourceAttrs = getResourceAttributes(req?.body);
    expect(resourceAttrs["service.name"]).toBe("aft-mcp-mac");
    expect(resourceAttrs["source"]).toBe("local-mac");
    expect(resourceAttrs["deployment.environment"]).toBe("dev");
    expect(resourceAttrs["team"]).toBe("ucs");

    const metrics = getMetrics(req?.body);
    const names = metrics.map((m) => m.name);
    expect(names).toContain("aft_tool_calls_total");
    expect(names).toContain("aft_tool_call_duration_ms_total");
    expect(names).toContain("aft_diagnostics_errors_total");

    const callsMetric = metrics.find((m) => m.name === "aft_tool_calls_total");
    const callsSum = isRecord(callsMetric?.sum) ? callsMetric.sum : undefined;
    expect(callsSum?.aggregationTemporality).toBe(2);
    expect(callsSum?.isMonotonic).toBe(true);
    const dataPoints = Array.isArray(callsSum?.dataPoints) ? callsSum.dataPoints : [];
    expect(dataPoints).toHaveLength(2);
    const okPoint = dataPoints.find(
      (dp) =>
        isRecord(dp) &&
        Array.isArray(dp.attributes) &&
        dp.attributes.some(
          (a) => isRecord(a) && a.key === "status" && isRecord(a.value) && a.value.stringValue === "ok"
        )
    );
    expect(isRecord(okPoint) ? okPoint.asInt : undefined).toBe("2");

    const durMetric = metrics.find((m) => m.name === "aft_tool_call_duration_ms_total");
    const durSum = isRecord(durMetric?.sum) ? durMetric.sum : undefined;
    const durPoints = Array.isArray(durSum?.dataPoints) ? durSum.dataPoints : [];
    const okDur = durPoints.find(
      (dp) =>
        isRecord(dp) &&
        Array.isArray(dp.attributes) &&
        dp.attributes.some(
          (a) => isRecord(a) && a.key === "status" && isRecord(a.value) && a.value.stringValue === "ok"
        )
    );
    expect(isRecord(okDur) ? okDur.asDouble : undefined).toBe(40);
  });

  test("preserves exact OTEL_EXPORTER_OTLP_METRICS_ENDPOINT without duplicating /v1/metrics", async () => {
    const collector = startFakeCollector();
    collectors.push(collector);

    const emitter = createTelemetryFromEnv({
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${collector.url}/custom/metrics`,
    });
    emitters.push(emitter);

    emitter.recordToolCall({
      tool: "ck_call_tool",
      status: "error",
      durationMs: 9,
      harness: "ck-fleet",
    });
    await emitter.flush();

    expect(collector.requests[0]?.path).toBe("/custom/metrics");
  });

  test("fails open without throwing when collector returns HTTP 500 or is unreachable", async () => {
    const collector = startFakeCollector(500);
    collectors.push(collector);
    const errors: unknown[] = [];

    const emitter = createTelemetryFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
      { onError: (err: unknown) => errors.push(err) }
    );
    emitters.push(emitter);

    emitter.recordToolCall({
      tool: "aft_grep",
      status: "ok",
      durationMs: 10,
      harness: "aft",
    });
    await expect(emitter.flush()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  test("parseAftDiagnosticErrors extracts error counts from AFT status bar", () => {
    expect(parseAftDiagnosticErrors([{ type: "text", text: "ok\n[AFT E3 W1 | D0 U0 C0 | T2]" }])).toBe(3);
    expect(parseAftDiagnosticErrors([{ type: "text", text: "ok\n[AFT E? W0]" }])).toBe(0);
    expect(parseAftDiagnosticErrors([{ type: "text", text: "plain output" }])).toBe(0);
  });

  test("withToolTelemetry records ok, isError, and thrown errors for ck-fleet and mc harnesses", async () => {
    const collector = startFakeCollector();
    collectors.push(collector);

    const emitter = createTelemetryFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url });
    emitters.push(emitter);

    const okRes = await withToolTelemetry(emitter, "ck_fleet_status", "ck-fleet", async () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    expect(okRes.content[0]?.text).toBe("ok");

    await withToolTelemetry(emitter, "ctx_search", "mc", async () => ({
      isError: true,
      content: [{ type: "text", text: "bad" }],
    }));

    await expect(
      withToolTelemetry(emitter, "ck_call_tool", "ck-fleet", async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    await emitter.flush();
    const metrics = getMetrics(collector.requests[0]?.body);
    const callsMetric = metrics.find((m) => m.name === "aft_tool_calls_total");
    const callsSum = isRecord(callsMetric?.sum) ? callsMetric.sum : undefined;
    const dataPoints = Array.isArray(callsSum?.dataPoints) ? callsSum.dataPoints : [];
    expect(dataPoints).toHaveLength(3);
  });
});
