# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **FactoryFactoryImpl (`ffimpl`)**, please report it privately rather than opening a public issue:

1. Use **GitHub Private Vulnerability Reporting** under the **Security** tab of `mcroydon/FactoryFactoryImpl` (**Report a vulnerability**).
2. Include a clear description of the affected component, reproduction steps, and the trust boundary crossed.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

---

## Supported Versions

`ffimpl` is currently in `v0.x` active development. Security fixes are released on the latest `0.3.x` minor/patch version (`>= 0.3.5` includes all Wave 1–3 hardening fixes).

---

## Security Architecture & Trust Boundaries

`ffimpl` treats four primary trust boundaries as hostile by default:

1. **Network Callers → Control Plane (`ffimpl ui` / `ffimpl serve`)**
   - Non-loopback binds (`--host 0.0.0.0`) fail closed without explicit authentication (`--auth-token` / `FFIMPL_UI_TOKEN`, pinned `--trust-proxy <cloudflare|tailscale|oauth2-proxy|header:<name>>` + `--trusted-proxies`, or GitHub OAuth).
   - Loopback binds (`127.0.0.1`) enforce DNS-rebinding protection (`Host` header + socket peer checks) and same-origin checks.
   - `trust.authorized_actors` fails closed when empty; optional `trust.readonly_actors` grants explicit read-only access without mutation rights.
   - Cloudflare Access mode supports cryptographic RS256 JWKS verification (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`).
   - Cookie sessions use per-session HMAC CSRF tokens, `HttpOnly; SameSite=Lax`, persistent revocation on logout, OAuth state cookie binding, security response headers (`CSP`, `X-Frame-Options: DENY`, `nosniff`), and per-IP sliding-window rate limits on `/api/auth/login` and `/webhooks/*`.
   - HTTP `/api/tick` refuses autonomy-weakening overrides (`draft: false`, `autoMerge: true`) unless `--allow-autonomy-override` is set; `/api/bench` confines suite/scorer paths inside `benchmarks/` and refuses host `verifyCommand` execution without `--allow-host-bench`.

2. **Public Repositories & External Issue/PR Authors → Engine**
   - `trust.issue_policy` defaults to `authorized-only`; `labeled-by-authorized` verifies `/issues/{n}/events` labeler identity and rejects post-label edits on unlocked issues.
   - GitHub PR merge readiness and merging reject cross-repository fork PRs, fail closed when zero CI checks exist, bind approvals to `(prNumber, headSha)`, and pass `sha: pr.head.sha` to `PUT /merge`.
   - Untrusted external issue bodies are wrapped in randomized per-call XML boundary delimiters (`<untrusted_issue_<hex>>`).

3. **Untrusted / Prompt-Injected Workers → Host & Guardrails**
   - Host environment scrubbing uses a strict minimal OS allowlist (`scrubHostEnv`) for shell workers, gates, MCP servers, ACP workers, CLI workers, and process twins.
   - OCI container sandboxes (`docker`, `podman`) enforce non-root `--user` (matching host non-root UID:GID on Linux), `--network none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit`, `--memory`, `--cpus`, secret-free argv (`-e KEY`), and timeout container cleanup (`rm -f`).
   - Both `worktree` and `clone` (`--separate-git-dir`) sandboxes store git metadata outside the writable container mount and mask `.git` read-only inside containers; host git invocations verify `.git` integrity and disable hooks/fsmonitor/ext-protocol (`SAFE_GIT_CONFIG_ARGS`).
   - Authoritative git diffs against immutable `baseCommitSha` enforce `trust.deny_paths` (defaulting to `[".github/workflows/**", "factory.yml", "AGENTS.md", ".git/**"]`) even if a worker creates commits inside the workspace.
   - Containerized CLI workers route through an ephemeral host-side LLM egress proxy bound to a single-use bearer token and strict provider path allowlist.
   - ACP permission requests fail closed by default (allowing only workspace-confined edits and denying terminal/shell unless opted in).

4. **Untrusted Repository Configs → Host CLI**
   - Executable `.ts`/`.mjs`/`.js` factory configs and external `plugins:` (`module:` / `command:`) are blocked unless the operator explicitly opts in with `--trust-config` (or `FFIMPL_TRUST_CONFIG=true`).
   - GitHub HTTPS credentials are passed via `GIT_CONFIG_COUNT` environment variables (never CLI `argv`) and redacted from errors, telemetry, and GitHub issue comments.
