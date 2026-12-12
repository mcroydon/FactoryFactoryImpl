# `@ffimpl/core`

Browser- and Node-safe core engine for **[FactoryFactoryImpl](https://github.com/mcroydon/FactoryFactoryImpl)** (`ffimpl/v1alpha1`).

> [!WARNING]
> **Early development — not suitable for production use.** `@ffimpl/core` (`v0.x`) is experimental pre-1.0 software for learning and isolated experimentation. APIs and schemas may change.

- Declarative `factory.yml` parser, CDK-style `defineFactory(...)` TypeScript helper, and Open Factory Spec (OFS) compatibility compiler
- Zod validation + JSON Schema Draft 2020-12 generator
- Implicit DAG resolution + Graphviz DOT & Mermaid exporters
- `FactoryEngine` (`plan` / `run`, bounded retry loops, dependency queues, `post_merge`, leases, Digital Twins, `trust:` guardrails, exact USD cost accounting & `max_wall_time_ms` / `max_files_changed` blast-radius caps)
- OFS-compatible benchmark suite parser & scorecard engine (`benchmarks/suite.yaml` + `tasks/*.yaml`)
- CNCF CloudEvents 1.0 (including `factory.worker.progress`) + OpenTelemetry GenAI (`gen_ai.*`) OTLP/JSON trace builder
- Browser-safe `VirtualFactoryWorld` + virtual plugins for in-browser simulation

## Install

```bash
npm install @ffimpl/core
```

## Quick Example

```ts
import { defineFactory, FactoryEngine, createVirtualPluginRegistry, VirtualFactoryWorld } from "@ffimpl/core";

const config = defineFactory({
  name: "my-factory",
  backlog: { plugin: "local-jsonl" },
  repo: { plugin: "local-git" },
  sandbox: { plugin: "git-worktree" },
  workers: { coder: { plugin: "coding-agent", model: "mock-sonnet" } },
  gates: { tests: { plugin: "shell", command: "npm test" } },
  target: { plugin: "local-release" },
  pipeline: [
    { stage: "code", worker: "coder" },
    { stage: "verify", gate: "tests", on_fail: { goto: "code", max_retries: 2 } },
    { stage: "release", target: "default" },
  ],
});
```

- **Interactive Story & Playground:** https://mcroydon.github.io/FactoryFactoryImpl/
- **Repository:** https://github.com/mcroydon/FactoryFactoryImpl
- **License:** MIT
