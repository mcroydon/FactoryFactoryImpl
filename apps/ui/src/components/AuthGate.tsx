import { FormEvent, useState } from "react";
import { api, setCsrfToken } from "../api";
import type { AuthMe } from "../types";

interface AuthGateProps {
  auth: AuthMe;
  onAuthenticated: () => Promise<void>;
}

export function AuthGate({ auth, onAuthenticated }: AuthGateProps) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.loginWithToken(token);
      setCsrfToken(res.csrfToken);
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-eyebrow">FFIMPL CONTROL PLANE</div>
        <h1>{auth.factoryName}</h1>
        <p className="muted">
          Sign in to inspect runs, review diffs, approve gates, and dispatch factory jobs.
        </p>

        {auth.hasGitHubOAuth && (
          <a className="btn btn-primary btn-block" href="/auth/github">
            Sign in with GitHub
          </a>
        )}

        {auth.hasTokenAuth && (
          <form className="auth-form" onSubmit={handleSubmit}>
            <label className="field-label" htmlFor="operator-token">
              Operator Token
            </label>
            <input
              id="operator-token"
              type="password"
              className="input"
              placeholder="FFIMPL_UI_TOKEN"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoFocus
            />
            <button type="submit" className="btn btn-primary btn-block" disabled={submitting || !token.trim()}>
              {submitting ? "Verifying…" : "Sign in with Token"}
            </button>
          </form>
        )}

        {auth.hasTrustProxy && !auth.hasTokenAuth && !auth.hasGitHubOAuth && (
          <div className="notice warn">
            This server expects reverse-proxy identity headers (<code>Cf-Access-Authenticated-User-Email</code> or{" "}
            <code>Tailscale-User-Login</code>). Access it through your configured Zero Trust proxy.
          </div>
        )}

        {error && <div className="notice err">{error}</div>}
      </div>
    </div>
  );
}
