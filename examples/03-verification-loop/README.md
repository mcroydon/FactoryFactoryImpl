# Chapter 03 — The Verification Loop (Self-Healing Cycles)

**What changed from Chapter 02:**
- Promoted CI from a one-way gate into a **bounded feedback loop** (`on_fail: { goto: code, max_retries: 3, feedback: true }`).
- Added a fast `syntax` sensor ahead of `unit-tests`.

Watch attempt 1 fail `node --test`, feed the exact assertion error back to the coder, and heal itself cleanly on attempt 2!

## Try it

```bash
npm run ffimpl -- plan examples/03-verification-loop
npm run ffimpl -- run examples/03-verification-loop
```
