# Chapter 01 — The Workshop (Classic DevOps Baseline)

**No AI yet!** Every software factory starts with four classic DevOps primitives:
1. **`backlog`** (`local-jsonl`) — where work enters.
2. **`repo`** (`local-git`) — versioned source code.
3. **`gates`** (`shell`) — automated CI (`node --test`).
4. **`target`** (`local-release`) — immutable release artifact output.

## Try it

```bash
npm run ffimpl -- plan examples/01-workshop
npm run ffimpl -- run examples/01-workshop
```
