# Chapter 06 — The Closed-Loop Neo-Factory (Swappable Plugins + Telemetry Feedback)

**What changed from Chapter 05:**
- Added **`probes.health`** (`local-health` → swappable to `http-health`) right after `release`.
- Added **`budgets`** (mechanical token & stage execution ceilings).
- Set `approval.mode: auto` (Level 5 Dark Factory) protected by automated unit tests, independent AI review, policy guardrails, and post-deploy observability.

Watch `ISS-1` ship `v0.1.1` with a cold health cache (`420ms` latency). The post-deploy probe catches the SLO breach, **automatically files `ISS-2` (`[regression, auto-filed]`) back into `backlog.jsonl`**, and the reconciliation loop immediately picks up `ISS-2`, warms the cache (`12ms`), cuts `v0.1.2`, and turns green!

## Try it

```bash
npm run ffimpl -- plan examples/06-closed-loop
npm run ffimpl -- run examples/06-closed-loop
```
