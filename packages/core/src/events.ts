/**
 * CloudEvents 1.0 + OpenTelemetry GenAI Semantic Conventions
 *
 * Every factory state transition emits a CloudEvent. Because events are
 * append-only and JSON-serializable, the exact same stream drives:
 *   1. Real-time CLI output
 *   2. Audit/replay logs (.factory/events.jsonl)
 *   3. The interactive side-by-side web story
 */

export type FactoryEventType =
  | "factory.plan.created"
  | "factory.run.started"
  | "factory.run.completed"
  | "factory.issue.claimed"
  | "factory.issue.deferred"
  | "factory.issue.decomposed"
  | "factory.issue.completed"
  | "factory.issue.blocked"
  | "factory.issue.opened"
  | "factory.merge.started"
  | "factory.merge.completed"
  | "factory.merge.skipped"
  | "factory.post_merge.started"
  | "factory.post_merge.completed"
  | "factory.sandbox.created"
  | "factory.sandbox.merged"
  | "factory.sandbox.cleaned"
  | "factory.stage.started"
  | "factory.stage.completed"
  | "factory.worker.invoked"
  | "factory.worker.progress"
  | "factory.worker.completed"
  | "factory.gate.evaluated"
  | "factory.retry.triggered"
  | "factory.deploy.completed"
  | "factory.probe.evaluated"
  | "factory.probe.run.started"
  | "factory.probe.run.completed"
  | "factory.scout.started"
  | "factory.scout.skipped"
  | "factory.scout.completed"
  | "factory.budget.halted"
  | "factory.twin.started"
  | "factory.twin.stopped"
  | "factory.lease.skipped";

export interface GenAiAttributes {
  "gen_ai.operation.name"?: "invoke_agent" | "execute_tool" | "evaluate";
  "gen_ai.agent.name"?: string;
  "gen_ai.request.model"?: string;
  "gen_ai.usage.input_tokens"?: number;
  "gen_ai.usage.output_tokens"?: number;
  "gen_ai.usage.cost_usd"?: number;
}

export interface FactoryCloudEvent<TData extends Record<string, unknown> = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  source: string;
  type: FactoryEventType;
  time: string;
  subject?: string;
  /** CloudEvents Distributed Tracing extension: W3C traceparent (`00-<traceId>-<spanId>-<flags>`) */
  traceparent?: string;
  /** CloudEvents Distributed Tracing extension: W3C tracestate */
  tracestate?: string;
  datacontenttype: "application/json";
  data: TData & GenAiAttributes;
}

export type EventSink = (event: FactoryCloudEvent) => void;

export class EventBus {
  private seq = 0;
  private readonly events: FactoryCloudEvent[] = [];
  private readonly sinks: EventSink[] = [];

  constructor(
    private readonly source: string,
    private readonly trace?: { traceparent?: string; tracestate?: string }
  ) {}

  subscribe(sink: EventSink): () => void {
    this.sinks.push(sink);
    return () => {
      const idx = this.sinks.indexOf(sink);
      if (idx >= 0) this.sinks.splice(idx, 1);
    };
  }

  emit<TData extends Record<string, unknown>>(
    type: FactoryEventType,
    data: TData & GenAiAttributes,
    subject?: string
  ): FactoryCloudEvent<TData> {
    this.seq += 1;
    const event: FactoryCloudEvent<TData> = {
      specversion: "1.0",
      id: `evt-${String(this.seq).padStart(4, "0")}`,
      source: this.source,
      type,
      time: new Date().toISOString(),
      ...(subject ? { subject } : {}),
      ...(this.trace?.traceparent ? { traceparent: this.trace.traceparent } : {}),
      ...(this.trace?.tracestate ? { tracestate: this.trace.tracestate } : {}),
      datacontenttype: "application/json",
      data,
    };
    this.events.push(event);
    for (const sink of this.sinks) {
      sink(event);
    }
    return event;
  }

  all(): readonly FactoryCloudEvent[] {
    return this.events;
  }

  toJsonLines(): string {
    return this.events.map((e) => JSON.stringify(e)).join("\n") + (this.events.length ? "\n" : "");
  }
}
