import { useMemo, useState } from "react";

interface SecurityViewProps {
  onGoToBridge: () => void;
  onSelectChapter: (idx: number) => void;
}

type BoundaryId = "all" | "control-plane" | "public-repo" | "worker-sandbox" | "config-supply";

interface TrustBoundary {
  id: Exclude<BoundaryId, "all">;
  number: string;
  title: string;
  arrow: string;
  summary: string;
  threatCount: number;
}

interface SecurityCase {
  id: string;
  boundary: Exclude<BoundaryId, "all">;
  severity: "Critical" | "High" | "Medium";
  title: string;
  shortTag: string;
  naiveFailure: string;
  whyPromptsFail: string;
  mechanicalDefense: string;
  controls: string[];
  verification: string;
}

const TRUST_BOUNDARIES: TrustBoundary[] = [
  {
    id: "control-plane",
    number: "01",
    title: "Network → Control Plane",
    arrow: "Browser / Proxy / Webhook → ffimpl serve",
    summary:
      "Auth fail-closed defaults, pinned reverse-proxy & Cloudflare Access JWT verification, DNS rebinding protection, per-session CSRF, and rate limiting.",
    threatCount: 3,
  },
  {
    id: "public-repo",
    number: "02",
    title: "Public Repo → Engine",
    arrow: "GitHub / Linear Issues, Comments & Fork PRs → Merge",
    summary:
      "Actor allowlists, post-label edit TOCTOU checks, same-repo SHA-bound PR merges, token-free error redaction, and randomized prompt boundaries.",
    threatCount: 3,
  },
  {
    id: "worker-sandbox",
    number: "03",
    title: "Compromised Worker → Host",
    arrow: "Prompt-Injected Agent / Container → Host FS & Secrets",
    summary:
      "Non-root containers, --separate-git-dir read-only .git masking, authoritative baseCommitSha diffs, symlink confinement, and allowlist env scrubbing.",
    threatCount: 4,
  },
  {
    id: "config-supply",
    number: "04",
    title: "Untrusted Config & Supply Chain",
    arrow: "Repo Config / OFS / CI → Host CLI & Multi-Replica State",
    summary:
      "Explicit --trust-config opt-in for executable configs/plugins, prototype-pollution guards, DB-side leases, SHA-pinned Actions, and live Docker CI.",
    threatCount: 2,
  },
];

const SECURITY_CASES: SecurityCase[] = [
  {
    id: "git-tampering",
    boundary: "worker-sandbox",
    severity: "Critical",
    title: ".git Config & Hook Tampering Inside Container Workspaces",
    shortTag: "Container → Host RCE",
    naiveFailure:
      "Mounting a repository read-write into Docker exposes `.git/config` or the `.git` worktree pointer file. A compromised worker can write `core.fsmonitor` or `core.hooksPath` inside the workspace; when the host runs `git status` or `git commit` after the container exits, it executes attacker commands on the host.",
    whyPromptsFail:
      "A prompt-injected coding agent running arbitrary build/test tools inside the container has full write access to anything mounted read-write unless `.git` is mechanically separated.",
    mechanicalDefense:
      "Both `worktree` and `clone` (`--separate-git-dir`) store git metadata outside the container mount and mask `/workspace/.git` as a read-only bind mount (`:ro`). Before every host `git` call, `verifyWorkspaceGitIntegrity()` inspects `.git` and `runSafeGit()` prepends `SAFE_GIT_CONFIG_ARGS` (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.sshCommand=false`, `protocol.ext.allow=never`).",
    controls: [
      "LocalGitRepoPlugin (--separate-git-dir)",
      "docker-sandbox.ts (:ro .git mask + non-root --user)",
      "workspace-security.ts (verifyWorkspaceGitIntegrity + SAFE_GIT_CONFIG_ARGS)",
    ],
    verification:
      "Unit tests in security.test.ts plus the live Docker sandbox integration test in CI verifying `/workspace/.git` cannot be overwritten from inside `node:26-alpine`.",
  },
  {
    id: "commit-diff-bypass",
    boundary: "worker-sandbox",
    severity: "High",
    title: "Worker-Created Git Commits Bypassing deny_paths & Reviewers",
    shortTag: "Guardrail Bypass",
    naiveFailure:
      "Inspecting changes with `git status --porcelain` misses any files a worker explicitly ran `git add && git commit` on inside the sandbox. The working tree looks clean (`changes: []`), so `deny_paths`, `max_files_changed`, Policy gates, and LLM judges approve an empty diff while `mergeWorkspace()` pushes the malicious commit.",
    whyPromptsFail:
      "Workers often have shell access to `git` and are trained to make commits—or an injected issue can instruct the worker to commit edits to `.github/workflows/`.",
    mechanicalDefense:
      "`WorkspaceHandle` captures an immutable `baseCommitSha` at creation. Before policy gates, reviewers, judges, and merges, `collectAuthoritativeGitChanges()` runs `git diff --name-status -z <baseCommitSha>` plus porcelain status, enforcing `DEFAULT_DENY_PATHS` (`.github/workflows/**`, `factory.yml`, `AGENTS.md`, `.git/**`) case-insensitively and hard-blocking even inside team stages.",
    controls: [
      "collectAuthoritativeGitChanges(ws, baseCommitSha)",
      "findDeniedPathViolation() with DEFAULT_DENY_PATHS",
      "engine.ts hard-block on deny_paths & max_files_changed",
    ],
    verification:
      "Regression tests verify worker-committed edits to `.github/workflows/pwn.yml`, `.GIT/config`, and case-variant paths are caught and hard-blocked before merge.",
  },
  {
    id: "symlink-escape",
    boundary: "worker-sandbox",
    severity: "Critical",
    title: "Host Arbitrary File Read/Write via Workspace & Remote Sandbox Symlinks",
    shortTag: "Filesystem Escape",
    naiveFailure:
      "Purely lexical path checks (`path.resolve` + `startsWith`) are defeated when a worker creates a symlink inside the workspace pointing to `/etc/passwd` or `~/.ssh/id_rsa`, or when a remote microVM returns `./.git/config` or `a/../.git/hooks/pre-commit` before canonicalization.",
    whyPromptsFail:
      "Host-side file tools (`agent-loop`, `applyChanges`, `remote-sandbox` sync, OFS/scout loaders) run with the host process's filesystem permissions, outside any container.",
    mechanicalDefense:
      "Every host read, write, and delete routes through `assertSafeWorkspacePath()` using canonical `fs.realpath(root)`, ancestor-component verification, and `fs.lstat()` rejecting live and dangling symbolic links unconditionally. Remote sandbox sync canonicalizes first, rejects any `.git` segment, enforces `deny_paths`, and caps synced file counts and bytes.",
    controls: [
      "assertSafeWorkspacePath() (realpath + lstat)",
      "remote-sandbox.ts canonical path + deny_paths + size caps",
      "ofs-loader.ts & scout source symlink confinement",
    ],
    verification:
      "Regression tests verify symlinks to outside files, dangling symlinks, and `./.git/config` remote sync payloads throw `Security violation` without touching host files.",
  },
  {
    id: "env-proxy-acp",
    boundary: "worker-sandbox",
    severity: "High",
    title: "Host Secret Exfiltration via Env Vars, LLM Proxy, MCP & ACP",
    shortTag: "Credential Isolation",
    naiveFailure:
      "Denylist env filtering misses `DATABASE_URL`, `PGPASSWORD`, `KUBECONFIG`, or `GOOGLE_APPLICATION_CREDENTIALS`; passing `-e KEY=VAL` to Docker exposes secrets in `ps`; unauthenticated host LLM proxies or permissive ACP handlers let a worker pivot onto host credentials or arbitrary shell commands.",
    whyPromptsFail:
      "Even an uncompromised agent running `env` or a noisy test harness can accidentally dump inherited host variables into logs or telemetry.",
    mechanicalDefense:
      "`scrubHostEnv()` switches to a strict minimal OS allowlist (`PATH`, `HOME`, `LANG`, etc.) across shell workers, gates, CLI workers, MCP servers, ACP workers, and process twins. OCI containers (`docker`/`podman`) pass `-e KEY` without values in `argv`, auto-containerize stdio MCP servers (`--network none --read-only --cap-drop=ALL`), and keep CLI workers on `--network none` by tunneling allowlisted LLM calls through a bind-mounted host Unix domain socket (`/run/ffimpl-llm.sock`) + single-use bearer token proxy. ACP permission callbacks fail closed by default.",
    controls: [
      "scrubHostEnv() strict OS allowlist + sanitizeInjectedEnv()",
      "llm-proxy.ts Unix-socket --network none bridge + bearer token",
      "mcp-client.ts containerized --network none stdio MCP loops",
      "acp-worker.ts default-deny evaluateAcpPermission()",
    ],
    verification:
      "Unit tests verify `DATABASE_URL`/`GITHUB_TOKEN` are stripped from MCP/shell/ACP children, OCI workers mount `/run/ffimpl-llm.sock` on `--network none`, unauthorized proxy requests return 401/403, and secrets never appear in Docker argv.",
  },
  {
    id: "fork-pr-hijack",
    boundary: "public-repo",
    severity: "Critical",
    title: "Fork PR Hijacking, Zero-Check Bypass & Stale Approval Merges",
    shortTag: "Supply-Chain Merge",
    naiveFailure:
      "Scanning open PRs by title/`Fixes #N` lets any stranger on a public repo open a newer fork PR referencing `#N` to hijack auto-merge. Passing when `check_runs.length === 0` lets unapproved first-time fork PRs skip CI, and omitting `sha` on `PUT /merge` creates a race where new commits land right after review.",
    whyPromptsFail:
      "Public GitHub repositories allow anyone to open fork PRs referencing any issue number at any time.",
    mechanicalDefense:
      "`GitHubPullRequestTargetPlugin` requires `pr.head.repo.full_name === repo` (same-repo PRs only), fails closed when zero CI checks/statuses exist, binds `/approve` and review checks to `(prNumber, headSha)` with full pagination, strips Markdown code blocks/quotes before matching `/approve`, passes `sha: pr.head.sha` to `PUT /merge`, and re-verifies checks after branch updates.",
    controls: [
      "isSameRepoPull() fork PR rejection",
      "SHA-bound PUT /merge + fail-closed 0-check guard",
      "Paginated SHA-bound reviews + code-fence-safe /approve",
    ],
    verification:
      "Regression tests in security.test.ts verify fork PRs are ignored, 0 check runs return `ready: false`, and fenced ```` ```/approve``` ```` comments do not unlock HumanGate.",
  },
  {
    id: "token-leak-comments",
    boundary: "public-repo",
    severity: "Critical",
    title: "GitHub Token Leakage via Git CLI argv & Public Issue Comments",
    shortTag: "Credential Disclosure",
    naiveFailure:
      "Passing `-c http.extraheader=AUTHORIZATION: basic <base64>` on the `git` command line exposes the token in `ps`—and when any `git push` fails, Node's error message embeds the full CLI argv, which the engine then posts to `.factory/events.jsonl` and as a public GitHub issue comment.",
    whyPromptsFail:
      "A single transient push rejection or branch-protection error is enough to publish a repo-write token onto a public issue thread.",
    mechanicalDefense:
      "`GitHubRepoPlugin` passes HTTPS auth via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` / `GIT_CONFIG_VALUE_0` environment variables (never CLI `argv` or `.git/config`). `redactSecrets()` scrubs auth headers, `x-access-token`, URL userinfo, and provider tokens in `runSafeGit()`, engine error comments, OTLP telemetry, and `redactFactoryConfigYaml()`.",
    controls: [
      "GIT_CONFIG_COUNT env-based ephemeral git auth",
      "redactSecrets() on git errors, telemetry & issue comments",
      "redactFactoryConfigYaml() AST YAML redactor in /api/doctor",
    ],
    verification:
      "Tests verify failed `git` errors, engine comments, and `/api/doctor` YAML never leak tokens, private keys, or Postgres DSN passwords.",
  },
  {
    id: "prompt-injection-toctou",
    boundary: "public-repo",
    severity: "Medium",
    title: "Untrusted Public Issues, Post-Label Edits & Static Delimiter Spoofing",
    shortTag: "Prompt Injection",
    naiveFailure:
      "Trusting a label alone under `labeled-by-authorized` allows an external author to edit their issue body *after* a maintainer labels it. Wrapping untrusted bodies in a static `<untrusted_issue_input>` tag lets an attacker close the tag inside their issue body and inject top-level instructions.",
    whyPromptsFail:
      "Issue bodies and titles are attacker-controlled text on public trackers; static XML tags are trivially broken out of.",
    mechanicalDefense:
      "`trust.issue_policy` defaults to `authorized-only`. Under `labeled-by-authorized`, `GitHubIssuesBacklogPlugin` inspects `/issues/{n}/events` to verify an authorized actor applied every required label and rejects unlocked issues edited after labeling. Linear enforces `trust.authorized_actors` against issue `creator`. Untrusted text is wrapped by `wrapUntrustedIssueInput()` in a randomized per-call `<untrusted_issue_<hex>>` boundary across all workers and judges.",
    controls: [
      "GitHub /issues/{n}/events labeler + updated_at TOCTOU check",
      "LinearBacklogPlugin creator allowlist + labelIds",
      "wrapUntrustedIssueInput() randomized nonce tags",
    ],
    verification:
      "Tests verify post-label edited issues and unauthorized labelers are rejected, and each call to `wrapUntrustedIssueInput()` emits a unique nonce tag.",
  },
  {
    id: "auth-fail-closed",
    boundary: "control-plane",
    severity: "Critical",
    title: "Fail-Open OAuth Allowlists & Reverse-Proxy Header Spoofing",
    shortTag: "Auth Bypass",
    naiveFailure:
      "Allowing an empty `trust.authorized_actors: []` to pass authorization lets any public GitHub user log into `/auth/github` as a full operator. Checking 4 proxy headers in fixed precedence without pinning a provider or checking `remoteAddress` lets callers behind Tailscale forge `Cf-Access-Authenticated-User-Email`.",
    whyPromptsFail:
      "Misconfigured auth defaults are silent until an exposed `ffimpl serve` instance is discovered on the network.",
    mechanicalDefense:
      "`isActorAuthorized()` fails closed when empty and requires exact case-insensitive matches (no email local-part stripping). `ffimpl serve` refuses non-loopback binds without auth, rejects bare `--trust-proxy`, requires explicit provider pinning (`cloudflare | tailscale | oauth2-proxy | header:<name>`) + `--trusted-proxies` CIDR checks, supports Cloudflare Access RS256 JWKS JWT verification, and isolates read access via explicit `trust.readonly_actors` and per-factory `/api/factories` filtering.",
    controls: [
      "Fail-closed isActorAuthorized() + trust.readonly_actors",
      "Pinned --trust-proxy + --trusted-proxies CIDR check",
      "verifyCloudflareAccessJwt() RS256 JWKS verification",
    ],
    verification:
      "Unit tests in server.test.ts verify empty allowlists reject, forged headers from untrusted peers fail, and RS256 Cloudflare JWTs validate `iss`, `aud`, `exp`, and signature.",
  },
  {
    id: "csrf-rebind-ratelimit",
    boundary: "control-plane",
    severity: "High",
    title: "Loopback DNS Rebinding, Login/Logout CSRF, Replays & Brute Force",
    shortTag: "Web & Session Security",
    naiveFailure:
      "Binding `127.0.0.1` without checking the `Host` header allows malicious websites to DNS-rebind to localhost and invoke `/api/tick`. Static CSRF tokens, unverified OAuth state cookies, and in-memory-only revocation/replay maps weaken multi-replica and post-restart session security.",
    whyPromptsFail:
      "Browser ambient credentials (cookies and loopback trust) are exercised automatically by cross-origin pages unless HTTP boundaries enforce origin, CSRF, and headers.",
    mechanicalDefense:
      "Loopback mode validates `Host` and peer socket IP. Every response sends `CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. Cookie sessions derive per-session HMAC CSRF tokens from `jti`; OAuth binds `state` to an `HttpOnly` cookie; login/logout reject form `Content-Type`s; per-IP sliding-window rate limits throttle `/api/auth/login` and `/webhooks/*`; and session revocations + webhook delivery IDs persist in `StateStore` across replicas.",
    controls: [
      "DNS rebinding Host + remoteAddress guard",
      "Per-session HMAC CSRF + OAuth state cookie + security headers",
      "Sliding-window 429 rate limits + StateStore revocation/replay",
    ],
    verification:
      "Tests in server.test.ts verify DNS rebinding returns 401/403, cross-replica logout immediately invalidates cookies, duplicate webhook deliveries dedup across replicas, and rate limits emit 429 + `Retry-After`.",
  },
  {
    id: "http-escalation",
    boundary: "control-plane",
    severity: "High",
    title: "HTTP Benchmark RCE, Autonomy Overrides & Config Secret Leaks",
    shortTag: "Privilege Escalation",
    naiveFailure:
      "Unconfined `POST /api/bench` suite/scorer paths allow reading arbitrary files or executing task `verifyCommand` directly on the host. Allowing `POST /api/tick` to set `draft: false` / `autoMerge: true` weakens repository autonomy over HTTP, while naive regex YAML redaction misses multi-line secrets and DSN passwords.",
    whyPromptsFail:
      "An operator or compromised browser session with UI access should not silently escalate past `factory.yml`'s safety boundaries or escape `benchmarks/`.",
    mechanicalDefense:
      "`POST /api/bench` confines suite/task/scorer paths inside `realpath(benchmarks/)` and refuses host `verifyCommand` execution without `--allow-host-bench`. `POST /api/tick` refuses autonomy-weakening overrides without `--allow-autonomy-override`. `POST /api/approve` binds `approvedBy` strictly to `session.actor`. `GET /api/doctor` uses AST-aware `redactFactoryConfigYaml()` and hides `configYaml` from read-only viewers.",
    controls: [
      "bench-runner.ts realpath confinement + --allow-host-bench",
      "--allow-autonomy-override guard on POST /api/tick",
      "session.actor approval binding + AST YAML redaction",
    ],
    verification:
      "Tests verify `../outside-suite.yaml` returns 403, host `verifyCommand` returns 403, `draft: false` returns 403, and spoofed `body.by` on `/api/approve` is ignored.",
  },
  {
    id: "untrusted-config-ofs",
    boundary: "config-supply",
    severity: "High",
    title: "Arbitrary Code Execution on Untrusted Repos (`factory.ts`, Plugins & OFS)",
    shortTag: "Config Supply Chain",
    naiveFailure:
      "Running `ffimpl plan` on a freshly cloned untrusted repo that contains `factory.ts` or external `plugins:` (`module:` / `command:`) would execute arbitrary JavaScript or binaries during read-only planning. OFS bundles with `__proto__` worker names or symlinked `worker.md` files could pollute prototypes or leak host files.",
    whyPromptsFail:
      "Engineers expect read-only commands like `ffimpl plan` and `ffimpl doctor` to inspect YAML safely without executing repo code.",
    mechanicalDefense:
      "Executable `.ts`/`.mjs`/`.js` factory configs and external `plugins:` fail closed unless the user explicitly passes `--trust-config` (or `FFIMPL_TRUST_CONFIG=true`). `compileOpenFactorySpec()` rejects `__proto__`/`constructor`/`prototype` identifiers and uses `Object.create(null)` maps; `loadOfsDirectory()` confines every file read via `realpath` + `lstat`.",
    controls: [
      "--trust-config / FFIMPL_TRUST_CONFIG=true gate",
      "ofs.ts prototype-pollution guard (Object.create(null))",
      "ofs-loader.ts symlink confinement",
    ],
    verification:
      "CLI and core tests verify `factory.mjs` and external plugins are blocked without `--trust-config`, `__proto__` OFS keys throw `Security violation`, and escaping OFS symlinks are ignored.",
  },
  {
    id: "state-ci-supply",
    boundary: "config-supply",
    severity: "Medium",
    title: "Distributed Lease Skew, Container Images & CI Supply-Chain Integrity",
    shortTag: "State & CI Hardening",
    naiveFailure:
      "Using client timestamps for PostgreSQL leases allows clock-skewed replicas to steal active issue leases; unlocked read-modify-write JSONB updates drop concurrent outcomes; floating GitHub Action tags and unpinned Docker installs widen CI/image supply-chain risk.",
    whyPromptsFail:
      "Concurrency and supply-chain bugs hide under single-node local demos and surface only in cloud runners or multi-replica deployments.",
    mechanicalDefense:
      "`PostgresStateStore` computes lease expiry using DB-side `NOW()` and wraps JSONB state updates in `BEGIN ... SELECT ... FOR UPDATE ... COMMIT` transactions. Dockerfiles drop `curl`, run read-only root-owned `/app`, prune dev deps, and version-pin agent CLIs. CI workflows enforce `permissions: { contents: read }`, pin every Action to full commit SHAs, run `npm audit --omit=dev --audit-level=high`, run a live Docker sandbox test, and use Dependabot.",
    controls: [
      "PostgresStateStore DB-side NOW() + FOR UPDATE transactions",
      "SHA-pinned GitHub Actions + Dependabot + npm audit",
      "Hardened non-root server.Dockerfile & agent.Dockerfile",
    ],
    verification:
      "tier2.test.ts verifies `NOW()` + `FOR UPDATE` SQL and multi-replica revocation tables; CI runs `npm audit` and live Docker isolation tests on every push and PR.",
  },
];

const OPT_IN_DEFAULTS: Array<{
  capability: string;
  safeDefault: string;
  optInFlag: string;
}> = [
  {
    capability: "Executable JS/TS configs & external plugins",
    safeDefault: "Blocked (fail closed even on plan / doctor)",
    optInFlag: "--trust-config or FFIMPL_TRUST_CONFIG=true",
  },
  {
    capability: "Non-loopback Control Plane (0.0.0.0)",
    safeDefault: "Refuses startup without explicit auth",
    optInFlag: "--auth-token, --trust-proxy <provider>, GitHub OAuth, or --allow-anonymous-read",
  },
  {
    capability: "Reverse-proxy identity headers",
    safeDefault: "Disabled; bare --trust-proxy rejected",
    optInFlag: "--trust-proxy cloudflare|tailscale|oauth2-proxy|header:<name> + --trusted-proxies",
  },
  {
    capability: "HTTP /api/bench host verifyCommand",
    safeDefault: "Blocked unless containerized / remote sandbox",
    optInFlag: "--allow-host-bench",
  },
  {
    capability: "HTTP /api/tick draft=false / autoMerge=true",
    safeDefault: "Blocked when weakening factory.yml",
    optInFlag: "--allow-autonomy-override",
  },
  {
    capability: "Public GitHub issue intake",
    safeDefault: "authorized-only (OWNER/MEMBER/COLLABORATOR or authorized_actors)",
    optInFlag: "trust.issue_policy: locked-only | labeled-by-authorized",
  },
  {
    capability: "Protected paths (deny_paths)",
    safeDefault: "[.github/workflows/**, factory.yml, AGENTS.md, .git/**]",
    optInFlag: "Explicit trust.deny_paths override in factory.yml",
  },
  {
    capability: "ACP worker terminal / shell execution",
    safeDefault: "Denied by default (workspace-confined edits only)",
    optInFlag: "worker.allow_terminal: true (inside container sandbox)",
  },
];

export function SecurityView({ onGoToBridge, onSelectChapter }: SecurityViewProps) {
  const [selectedBoundary, setSelectedBoundary] = useState<BoundaryId>("all");
  const [selectedCaseId, setSelectedCaseId] = useState<string>(SECURITY_CASES[0].id);

  const filteredCases = useMemo(
    () =>
      selectedBoundary === "all"
        ? SECURITY_CASES
        : SECURITY_CASES.filter((c) => c.boundary === selectedBoundary),
    [selectedBoundary]
  );

  const activeCase = useMemo(
    () => filteredCases.find((c) => c.id === selectedCaseId) ?? filteredCases[0] ?? SECURITY_CASES[0],
    [filteredCases, selectedCaseId]
  );

  const handleSelectBoundary = (boundary: BoundaryId) => {
    setSelectedBoundary(boundary);
    const matching =
      boundary === "all"
        ? SECURITY_CASES
        : SECURITY_CASES.filter((c) => c.boundary === boundary);
    if (matching.length > 0 && !matching.some((c) => c.id === selectedCaseId)) {
      setSelectedCaseId(matching[0].id);
    }
  };

  return (
    <article className="doc-page">
      <div className="doc-shell">
        <header className="doc-header">
          <div className="doc-meta">SECURITY &amp; TRUST MODEL · V0.4.0 HARDENED</div>
          <h2>Designing an Autonomous Factory for Hostile Inputs</h2>
          <p className="doc-intro">
            Running an LLM coding agent on a private toy repo is easy. Running an autonomous software
            factory against public GitHub issues, untrusted PRs, containerized workers, and a web
            Control Plane is a multi-boundary security problem. Every control below is enforced{" "}
            <strong>mechanically in code</strong>—never by asking the model politely to behave.
          </p>

          <div className="sec-stat-strip">
            <div className="sec-stat-card">
              <span className="sec-stat-val">4</span>
              <span className="sec-stat-lbl">Hostile Trust Boundaries</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">49</span>
              <span className="sec-stat-lbl">Audit Findings Remediated</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">75+</span>
              <span className="sec-stat-lbl">Automated Security &amp; Engine Tests</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">Fail-Closed</span>
              <span className="sec-stat-lbl">Auth, Sandboxes, Configs &amp; Merges</span>
            </div>
          </div>
        </header>

        <section className="doc-section">
          <h3>1. Interactive Trust-Boundary Explorer</h3>
          <p className="doc-sub">
            Select a trust boundary to filter real failure modes uncovered during our six-phase security
            audit, then inspect how naive software factories fail and the exact mechanical defense{" "}
            <code>ffimpl</code> enforces instead.
          </p>

          <div className="sec-boundary-grid">
            {TRUST_BOUNDARIES.map((b) => {
              const isSelected = selectedBoundary === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  className={`sec-boundary-card ${isSelected ? "active" : ""}`}
                  onClick={() => handleSelectBoundary(isSelected ? "all" : b.id)}
                >
                  <div className="sec-boundary-head">
                    <span className="sec-boundary-num">Boundary {b.number}</span>
                    <span className="sec-boundary-count">{b.threatCount} defenses</span>
                  </div>
                  <h4>{b.title}</h4>
                  <div className="sec-boundary-arrow">{b.arrow}</div>
                  <p>{b.summary}</p>
                </button>
              );
            })}
          </div>

          <div className="sec-filter-bar">
            <span className="sec-filter-label">
              Showing <strong>{filteredCases.length}</strong> of {SECURITY_CASES.length} threat models
              {selectedBoundary !== "all"
                ? ` in ${TRUST_BOUNDARIES.find((b) => b.id === selectedBoundary)?.title}`
                : " across all 4 boundaries"}
            </span>
            {selectedBoundary !== "all" && (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => handleSelectBoundary("all")}
              >
                Show all boundaries
              </button>
            )}
          </div>

          <div className="sec-explorer-grid">
            <div className="sec-case-list" role="tablist" aria-label="Security threat models">
              {filteredCases.map((c) => {
                const isSelected = activeCase.id === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`sec-case-item ${isSelected ? "active" : ""}`}
                    onClick={() => setSelectedCaseId(c.id)}
                  >
                    <div className="sec-case-meta">
                      <span className={`sec-sev sec-sev-${c.severity.toLowerCase()}`}>
                        {c.severity}
                      </span>
                      <span className="sec-case-tag">{c.shortTag}</span>
                    </div>
                    <div className="sec-case-title">{c.title}</div>
                  </button>
                );
              })}
            </div>

            <div className="sec-case-detail" role="tabpanel">
              <div className="sec-detail-header">
                <span className={`sec-sev sec-sev-${activeCase.severity.toLowerCase()}`}>
                  {activeCase.severity} Risk Class
                </span>
                <span className="sec-detail-boundary">
                  {TRUST_BOUNDARIES.find((b) => b.id === activeCase.boundary)?.title}
                </span>
              </div>

              <h4>{activeCase.title}</h4>

              <div className="sec-detail-block sec-block-danger">
                <div className="sec-block-label">How Naive Factories Fail</div>
                <p>{activeCase.naiveFailure}</p>
              </div>

              <div className="sec-detail-block sec-block-warn">
                <div className="sec-block-label">Why Prompting Alone Fails</div>
                <p>{activeCase.whyPromptsFail}</p>
              </div>

              <div className="sec-detail-block sec-block-safe">
                <div className="sec-block-label">Mechanical Defense in ffimpl</div>
                <p>{activeCase.mechanicalDefense}</p>
              </div>

              <div className="sec-detail-footer">
                <div>
                  <div className="sec-block-label">Enforcing Controls</div>
                  <div className="sec-pill-row">
                    {activeCase.controls.map((ctrl) => (
                      <code key={ctrl} className="sec-control-pill">
                        {ctrl}
                      </code>
                    ))}
                  </div>
                </div>
                <div className="sec-verify-note">
                  <strong>Verification:</strong> {activeCase.verification}
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="doc-section">
          <h3>2. Fail-Closed Defaults vs. Explicit Operator Opt-Ins</h3>
          <p className="doc-sub">
            Every risky capability in <code>ffimpl</code> is off by default. Relaxing a boundary
            requires an explicit CLI flag or declarative config choice—and runtime CLI overrides can
            never weaken <code>trust.*</code>.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Fail-Closed Default</th>
                  <th>Explicit Operator Opt-In</th>
                </tr>
              </thead>
              <tbody>
                {OPT_IN_DEFAULTS.map((row) => (
                  <tr key={row.capability}>
                    <td>
                      <strong>{row.capability}</strong>
                    </td>
                    <td>{row.safeDefault}</td>
                    <td>
                      <code>{row.optInFlag}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="doc-section">
          <h3>3. Pre-Deployment Security Checklist</h3>
          <p className="doc-sub">
            Before pointing <code>ffimpl</code> at any shared or public repository, verify these six
            layers are in place alongside our{" "}
            <a
              href="https://github.com/mcroydon/FactoryFactoryImpl/blob/main/SECURITY.md"
              target="_blank"
              rel="noreferrer"
            >
              SECURITY.md policy
            </a>
            :
          </p>

          <div className="doc-grid">
            <div className="doc-card">
              <h4>1. Pin actors &amp; keep drafts on</h4>
              <p>
                Set explicit <code>trust.authorized_actors</code>, keep{" "}
                <code>issue_policy: authorized-only</code>, <code>target.draft: true</code>, and{" "}
                <code>scout.mode: propose</code> until your test &amp; holdout suites earn trust.
              </p>
            </div>
            <div className="doc-card">
              <h4>2. Isolate workers in containers</h4>
              <p>
                Use <code>sandbox: docker | podman | apple-container</code> with{" "}
                <code>network: none</code>, <code>read_only: true</code>, and{" "}
                <code>sandbox.agent_image</code> so CLI agents and stdio MCP servers stay on{" "}
                <code>--network none</code> and reach allowlisted LLMs exclusively via the host
                Unix-socket egress proxy.
              </p>
            </div>
            <div className="doc-card">
              <h4>3. Scope tokens &amp; protect main</h4>
              <p>
                Use short-lived GitHub App tokens or a fine-grained PAT <em>without</em>{" "}
                <code>workflows: write</code>, plus GitHub branch protection requiring passing CI
                checks on <code>main</code>.
              </p>
            </div>
            <div className="doc-card">
              <h4>4. Pin Control Plane auth</h4>
              <p>
                On non-loopback hosts, combine <code>--auth-token</code> or pinned{" "}
                <code>--trust-proxy cloudflare</code> + <code>CF_ACCESS_TEAM_DOMAIN</code>/
                <code>CF_ACCESS_AUD</code> + <code>--trusted-proxies</code> and HMAC{" "}
                <code>--webhook-secret</code>.
              </p>
            </div>
          </div>
        </section>

        <footer className="doc-footer">
          <button type="button" className="secondary-btn" onClick={onGoToBridge}>
            ← Back to 07: DevOps Bridge
          </button>
          <button type="button" className="doc-primary-btn" onClick={() => onSelectChapter(3)}>
            Try Chapter 04: Holdouts &amp; Gates →
          </button>
        </footer>
      </div>
    </article>
  );
}
