import { type ReactNode, useEffect, useState } from "react";
import { api } from "../lib/api";

export function AuthGate({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [authed, setAuthed] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupLocal, setSetupLocal] = useState(true);
  const [ssoEnabled, setSsoEnabled] = useState(false);
  // The second step after a right password, or after the admin's single sign-on (AoN Sign-In 2.0.1, S-2FA-5).
  const [codeStep, setCodeStep] = useState(false);
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    // A single sign-on answer comes back as /?sso_error=<message>, or /?second_step=1 when the hub's own second
    // step is still asked for.
    const params = new URLSearchParams(window.location.search);
    const ssoError = params.get("sso_error");
    if (ssoError) setError(ssoError);
    if (params.get("second_step") === "1") setCodeStep(true);
    if (ssoError || params.has("second_step")) window.history.replaceState(null, "", window.location.pathname);
    check();
  }, []);

  async function check() {
    setLoading(true);
    try {
      const status = await api.authStatus();
      setSetupRequired(status.setupRequired);
      setSetupLocal(status.setupLocal);
      setSsoEnabled(Boolean(status.ssoEnabled));
      if (!status.setupRequired) {
        await api.me();
        setAuthed(true);
      }
    } catch {
      setAuthed(false);
    } finally {
      setLoading(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    try {
      if (setupRequired) await api.setup(username, code, password, repeat);
      else if (codeStep) await api.loginCode(code);
      else if ((await api.login(username, password)).secondStep) {
        setPassword("");
        setCode("");
        setCodeStep(true);
        return;
      }
      setAuthed(true);
    } catch (err: any) {
      setError(err.message);
      // After 5 wrong codes or 5 minutes the pending step ends: the password is needed again.
      if (codeStep && err.body?.stepEnded) {
        setCode("");
        setCodeStep(false);
      }
    }
  }

  if (loading) return <Centered>Loading…</Centered>;
  if (authed) return <>{children}</>;

  return (
    <Centered>
      <form onSubmit={submit} className="w-80 max-w-full space-y-3 rounded-2xl border border-line bg-panel p-6 shadow-prompt">
        <h1 className="text-xl font-semibold text-ink">
          {setupRequired ? "Set your password" : codeStep ? "Second step" : "Sign in"}
        </h1>
        {codeStep && !setupRequired && (
          <>
            <p className="text-sm text-mute">Enter the 6-digit code from your authenticator app, or a backup code.</p>
            <input
              className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
              placeholder="Code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
            />
          </>
        )}
        {!(codeStep && !setupRequired) && (
          <>
        {setupRequired && (
          <p className="text-sm text-mute">
            Enter the username (default <code>aon0829</code>), the setup code from the server log (Unraid: Docker &gt;
            AppForgeHub &gt; Logs) and a new password of at least 12 characters. The code works once.
          </p>
        )}
        {setupRequired && !setupLocal && (
          <p className="text-sm text-warn">Setup works only from your local network.</p>
        )}
        <input
          className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
          placeholder="Username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoFocus
        />
        {setupRequired && (
          <input
            className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
            placeholder="Setup code"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        )}
        <input
          className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
          placeholder={setupRequired ? "New password" : "Password"}
          type="password"
          autoComplete={setupRequired ? "new-password" : "current-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {setupRequired && (
          <input
            className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
            placeholder="Repeat new password"
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
        )}
          </>
        )}
        {error && <p className="text-sm text-bad">{error}</p>}
        <button className="w-full rounded-lg bg-cta px-3 py-2 font-medium text-cta-ink hover:bg-cta-hover">
          {setupRequired ? "Save and sign in" : codeStep ? "Continue" : "Sign in"}
        </button>
        {!setupRequired && !codeStep && ssoEnabled && (
          <a
            href="/api/auth/oidc/start"
            className="block w-full rounded-lg border border-line bg-panel px-3 py-2 text-center text-ink hover:bg-raised"
          >
            Sign in with single sign-on
          </a>
        )}
        {codeStep && (
          <button type="button" className="w-full text-sm text-mute hover:text-ink" onClick={() => (setCodeStep(false), setCode(""), setError(""))}>
            Back to sign in
          </button>
        )}
      </form>
    </Centered>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-page p-4 text-ink">{children}</div>
  );
}
