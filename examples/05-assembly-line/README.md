# Chapter 05 — The Assembly Line (Multi-Agent Team + Skills + Backstage Context)

**What changed from Chapter 04:**
- Added **`concurrency: 2`** and a **`teams.delivery`** assembly line (`planner → coder → reviewer`).
- Attached reusable **AAIF `SKILL.md`** packs and **MCP tool bindings** (`mcp://repo-search`, `mcp://test-runner`).
- Loaded **`catalog-info.yaml`** (Backstage IDP metadata) alongside `AGENTS.md` as semantic context for agents!

Watch `EPIC-1` get decomposed into 2 sub-beads, worked in parallel isolated worktrees, independently reviewed, verified, and shipped.

## Try it

```bash
npm run ffimpl -- plan examples/05-assembly-line
npm run ffimpl -- run examples/05-assembly-line
```
