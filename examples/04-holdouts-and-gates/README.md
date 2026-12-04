# Chapter 04 — Trust Without Reading Every Line (Holdouts, Policies & Human Gates)

**What changed from Chapter 03:**
- Added **`holdouts`** (`holdout-suite`, `hidden_from_workers: true`) — stored *outside* the repo worktree (the StrongDM Dark Factory pattern). Attempt 1 passes the visible unit test with a brittle shortcut, gets caught by the hidden holdout, and fixes it on attempt 2.
- Added **`guardrails`** (`policy`) — mechanical caps on diff lines, protected paths, and token spend.
- Added **`approval`** (`human`) — defaults to `mode: required` (Level 4). Pass `--approve` or flip to `mode: auto` to cross into Level 5 ("Dark Factory").

## Try it

```bash
# Pauses at human gate after healing past the hidden holdout:
npm run ffimpl -- run examples/04-holdouts-and-gates

# Or approve & ship:
npm run ffimpl -- run examples/04-holdouts-and-gates --approve
```
