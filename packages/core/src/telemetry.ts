import { FactoryCloudEvent } from "./events.js";

/**
 * USD Cost Accounting + OpenTelemetry OTLP/JSON Trace Export
 *
 * Tracks exact factory economics ($/issue, $/merged PR) and converts the
 * CloudEvents 1.0 stream into standard OpenTelemetry `resourceSpans` with
 * GenAI semantic conventions ready for Grafana, Honeycomb, or Jaeger.
 */

export interface ModelPricing {
  /** USD per 1M input tokens */
  inputPerMillion: number;
  /** USD per 1M output tokens */
  outputPerMillion: number;
}

const MODEL_PRICING_TABLE: Array<{ match: RegExp; pricing: ModelPricing }> = [
  { match: /claude.*opus/i, pricing: { inputPerMillion: 15, outputPerMillion: 75 } },
  { match: /claude.*sonnet/i, pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
  { match: /claude.*haiku/i, pricing: { inputPerMillion: 0.8, outputPerMillion: 4 } },
  { match: /gpt-4\.1-mini|gpt-4o-mini/i, pricing: { inputPerMillion: 0.4, outputPerMillion: 1.6 } },
  { match: /gpt-4\.1|gpt-4o|codex/i, pricing: { inputPerMillion: 2.5, outputPerMillion: 10 } },
  { match: /o3|o1/i, pricing: { inputPerMillion: 10, outputPerMillion: 40 } },
  { match: /gemini.*carbon/i, pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
  { match: /gemini.*neon/i, pricing: { inputPerMillion: 1.5, outputPerMillion: 10 } },
  { match: /gemini.*hydrogen|gemini.*flash/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 } },
  { match: /gemini.*pro/i, pricing: { inputPerMillion: 1.25, outputPerMillion: 10 } },
  { match: /mock-opus/i, pricing: { inputPerMillion: 15, outputPerMillion: 75 } },
  { match: /mock-sonnet/i, pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
];

export function estimateCostUsd(
  model: string | undefined,
  inputTokens: number,
  outputTokens: number
): number {
  if (!model || (inputTokens <= 0 && outputTokens <= 0)) return 0;
  const entry = MODEL_PRICING_TABLE.find((p) => p.match.test(model));
  const pricing = entry?.pricing ?? { inputPerMillion: 2, outputPerMillion: 8 };
  const cost =
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion;
  return Number(cost.toFixed(6));
}

function toHexId(seed: string, len: number): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let out = "";
  let cur = hash >>> 0;
  while (out.length < len) {
    cur = Math.imul(cur ^ (cur >>> 15), 2246822507) >>> 0;
    out += cur.toString(16).padStart(8, "0");
  }
  return out.slice(0, len);
}

function toOtelAttr(key: string, val: unknown): Record<string, unknown> | null {
  if (typeof val === "string") return { key, value: { stringValue: val } };
  if (typeof val === "number" && Number.isFinite(val)) {
    return Number.isInteger(val)
      ? { key, value: { intValue: String(val) } }
      : { key, value: { doubleValue: val } };
  }
  if (typeof val === "boolean") return { key, value: { boolValue: val } };
  return null;
}

export interface W3cTraceContext {
  version: "00";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
  traceparent: string;
  tracestate?: string;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

function randomHex(len: number, fallbackSeed: string): string {
  const bytes = new Uint8Array(Math.ceil(len / 2));
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, len);
    if (hex !== "0".repeat(len)) return hex;
  }
  const fallback = toHexId(`${fallbackSeed}:${Date.now()}:${Math.random()}`, len);
  return fallback === "0".repeat(len) ? `${"a".repeat(len - 1)}1` : fallback;
}

/**
 * Formats a W3C Trace Context Level 1 `traceparent` header (`00-<traceId>-<spanId>-<flags>`).
 */
export function formatTraceparent(traceId: string, spanId: string, traceFlags = "01"): string {
  return `00-${traceId.toLowerCase()}-${spanId.toLowerCase()}-${traceFlags.toLowerCase()}`;
}

/**
 * Parses and validates a W3C Trace Context Level 1 `traceparent` string.
 * Rejects malformed strings, version `ff`, and all-zero trace/span IDs.
 */
export function parseTraceparent(
  raw: string | undefined,
  tracestate?: string
): W3cTraceContext | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;
  const [, version, traceId, spanId, traceFlags] = match;
  if (version === "ff" || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) {
    return null;
  }
  const cleanState = typeof tracestate === "string" && tracestate.trim() ? tracestate.trim() : undefined;
  return {
    version: "00",
    traceId,
    spanId,
    traceFlags,
    traceparent: formatTraceparent(traceId, spanId, traceFlags),
    ...(cleanState ? { tracestate: cleanState } : {}),
  };
}

/**
 * Creates a W3C Trace Context for a factory run. If a valid parent `traceparent` is supplied,
 * inherits its `traceId` and links `parentSpanId` to the upstream span so cross-runner spans
 * stitch into a single distributed trace in Grafana Tempo, Honeycomb, Datadog, or Jaeger.
 */
export function createTraceContext(
  parent?: string | W3cTraceContext,
  seed = "ffimpl",
  tracestate?: string
): W3cTraceContext {
  const parsedParent =
    typeof parent === "string" ? parseTraceparent(parent, tracestate) : parent ?? null;
  const traceId = parsedParent ? parsedParent.traceId : randomHex(32, `${seed}:trace`);
  const spanId = randomHex(16, `${seed}:span`);
  const traceFlags = parsedParent?.traceFlags ?? "01";
  const cleanState =
    (typeof tracestate === "string" && tracestate.trim() ? tracestate.trim() : undefined) ??
    parsedParent?.tracestate;
  return {
    version: "00",
    traceId,
    spanId,
    ...(parsedParent ? { parentSpanId: parsedParent.spanId } : {}),
    traceFlags,
    traceparent: formatTraceparent(traceId, spanId, traceFlags),
    ...(cleanState ? { tracestate: cleanState } : {}),
  };
}

/**
 * Converts a sequence of Factory CloudEvents into an OpenTelemetry OTLP/JSON
 * ExportTraceServiceRequest payload (`resourceSpans`).
 *
 * When a W3C `traceparent` is provided via `options.traceparent` or on the CloudEvents
 * themselves, all spans inherit that exact `traceId` and stitch onto the parent span.
 */
export function buildOtlpTracePayload(
  events: readonly FactoryCloudEvent[],
  serviceName: string,
  options?: { traceparent?: string; tracestate?: string }
): Record<string, unknown> {
  const inherited =
    parseTraceparent(options?.traceparent, options?.tracestate) ??
    parseTraceparent(
      events.find((e) => typeof e.traceparent === "string")?.traceparent,
      options?.tracestate ?? events.find((e) => typeof e.tracestate === "string")?.tracestate
    );
  const traceId = inherited?.traceId ?? toHexId(`${serviceName}:${events[0]?.time ?? Date.now()}`, 32);
  const rootSpanId = inherited?.spanId ?? toHexId(`${traceId}:root`, 16);
  const traceparentStr = inherited?.traceparent ?? formatTraceparent(traceId, rootSpanId);
  const tracestateStr = inherited?.tracestate ?? options?.tracestate;

  const spans = events.map((ev, idx) => {
    const startNs = BigInt(Date.parse(ev.time) || Date.now()) * 1_000_000n;
    const nextEv = events[idx + 1];
    const nextNs = nextEv ? BigInt(Date.parse(nextEv.time) || Date.now()) * 1_000_000n : startNs + 5_000_000n;
    const endNs = nextNs > startNs ? nextNs : startNs + 1_000_000n;

    const evTrace = parseTraceparent(ev.traceparent, ev.tracestate);
    const spanTraceId = evTrace?.traceId ?? traceId;
    const spanParentId = evTrace?.spanId ?? rootSpanId;

    const attributes: Record<string, unknown>[] = [];
    const add = (k: string, v: unknown) => {
      const attr = toOtelAttr(k, v);
      if (attr) attributes.push(attr);
    };

    add("factory.event.id", ev.id);
    add("factory.event.type", ev.type);
    add("trace.traceparent", ev.traceparent ?? traceparentStr);
    if (ev.tracestate ?? tracestateStr) add("trace.tracestate", ev.tracestate ?? tracestateStr);
    if (ev.subject) add("factory.issue.id", ev.subject);

    for (const [k, v] of Object.entries(ev.data)) {
      add(k, v);
    }

    const failed =
      (ev.type === "factory.gate.evaluated" && ev.data.passed === false) ||
      (ev.type === "factory.probe.evaluated" && ev.data.healthy === false) ||
      ev.type === "factory.issue.blocked";

    return {
      traceId: spanTraceId,
      spanId: toHexId(`${spanTraceId}:${ev.id}:${idx}`, 16),
      parentSpanId: spanParentId,
      name: ev.type,
      kind: 1, // SPAN_KIND_INTERNAL
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes,
      status: { code: failed ? 2 : 1 },
    };
  });

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "telemetry.sdk.name", value: { stringValue: "FactoryFactoryImpl" } },
            { key: "telemetry.sdk.version", value: { stringValue: "0.6.0" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "@ffimpl/core", version: "0.6.0" },
            spans,
          },
        ],
      },
    ],
  };
}

/**
 * Exports an OTLP/JSON trace payload to an OpenTelemetry collector endpoint
 * (e.g. `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318/v1/traces`).
 */
export async function exportOtlpTraces(
  events: readonly FactoryCloudEvent[],
  serviceName: string,
  endpoint: string,
  extraHeaders: Record<string, string> = {},
  traceOptions?: { traceparent?: string; tracestate?: string }
): Promise<{ ok: boolean; status: number; spanCount: number }> {
  const payload = buildOtlpTracePayload(events, serviceName, traceOptions);
  const url = endpoint.endsWith("/v1/traces") ? endpoint : `${endpoint.replace(/\/$/, "")}/v1/traces`;
  const effectiveTp =
    traceOptions?.traceparent ?? events.find((e) => typeof e.traceparent === "string")?.traceparent;
  const effectiveTs =
    traceOptions?.tracestate ?? events.find((e) => typeof e.tracestate === "string")?.tracestate;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(effectiveTp ? { traceparent: effectiveTp } : {}),
      ...(effectiveTs ? { tracestate: effectiveTs } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status, spanCount: events.length };
}
