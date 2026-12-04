# AGENTS.md

- Never hardcode production payment URLs; read `process.env.TWIN_PAYMENTS_URL`.
- Validate all monetary inputs (`amount > 0`) with explicit error codes.
- Run `node --test` and leave zero TODO/FIXME stubs.
