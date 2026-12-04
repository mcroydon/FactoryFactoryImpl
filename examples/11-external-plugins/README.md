# Bonus Chapter 11 — External Plugins (ESM/npm + Python JSON-RPC 2.0)

Shows how to extend `FactoryFactoryImpl` **without modifying the repo** using the top-level `plugins:` block:

1. **ESM / npm Plugin (`plugins/changelog-target.mjs`):** Exports `register(registry)` to register a custom `changelog-release` deployment target. Published npm packages work the exact same way (`module: "@acme/factory-plugin-jira"`).
2. **Python JSON-RPC 2.0 Plugin (`plugins/license_gate.py`):** Any executable in Python, Go, Rust, or Bash speaking newline-delimited JSON-RPC 2.0 over stdin/stdout can implement any of the 7 primitives (`backlog`, `repo`, `worker`, `gate`, `target`, `probe`, `twin`) plus optional `plugin.describe` for `ffimpl doctor`.

## Try it

```bash
npm run ffimpl -- doctor examples/11-external-plugins
npm run ffimpl -- plan   examples/11-external-plugins
npm run ffimpl -- run    examples/11-external-plugins
```

Watch Attempt 1 sneak in a `GPL-3.0` header, get rejected by the external **Python** `license-check` gate, loop back to fix it to `MIT` on Attempt 2, and deploy through the external **ESM** `changelog-release` target!
