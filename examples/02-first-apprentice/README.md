# Chapter 02 — The First Apprentice (Single Agent + Sandbox)

**What changed from Chapter 01:**
- Added **`sandbox: git-worktree`** so the agent works on an isolated branch without ever touching `main` directly.
- Replaced the deterministic shell script with **`worker: coding-agent`**, which automatically reads **`AGENTS.md`** (the AAIF standard) from the repo.

This is the first principle of **Harness Engineering**: `Agent = Model + Harness`.

## Try it

```bash
npm run ffimpl -- plan examples/02-first-apprentice
npm run ffimpl -- run examples/02-first-apprentice
```
