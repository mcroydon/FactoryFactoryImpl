# Bonus Chapter 10 — Dark Factory Patterns (Digital Twins + LLM Judge + Async Approvals)

Demonstrates StrongDM's Digital Twin Universe and probabilistic satisfaction rubric alongside crash-safe async approvals and OpenTelemetry traces:

- **`twins.payments`:** Starts before verification, exports `TWIN_PAYMENTS_URL` and `PAYMENTS_MODE=twin` to test gates, and tears down cleanly when the run finishes.
- **`gates.satisfaction` (`llm-judge`):** Scores candidate changes `0.0–1.0` against natural-language criteria (`min_score: 0.85`). Attempt 1 passes unit tests but fails the rubric (unfinished stub / missing validation), loops back with feedback, and passes Attempt 2.
- **`gates.approval` (`human`):** Pauses into `in_review` and persists state in `.factory/state.json`. Approve asynchronously with `ffimpl approve ISS-1` and resume!
- **OTLP & Cost:** Every run writes `.factory/traces.otlp.json` and reports estimated USD cost.

## Try it

```bash
# 1. Run once — boots twin, heals past llm-judge on Attempt 2, pauses at human gate:
npm run ffimpl -- run examples/10-dark-factory-twins

# 2. Approve asynchronously in .factory/state.json:
npm run ffimpl -- approve ISS-1 examples/10-dark-factory-twins

# 3. Resume (or run `ffimpl watch`) — ships ISS-1 and prints USD cost + OTLP trace path:
npm run ffimpl -- run examples/10-dark-factory-twins
npm run ffimpl -- status examples/10-dark-factory-twins
```
