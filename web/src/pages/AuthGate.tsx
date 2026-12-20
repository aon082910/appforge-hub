import { type ReactNode, useEffect, useState } from "react";
import { api } from "../lib/api";

export function AuthGate({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [authed, setAuthed] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupLocal, setSetupLocal] = useState(true);
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    check();
  }, []);

  async function check() {
    setLoading(true);
    try {
      const status = await api.authStatus();
      setSetupRequired(status.setupRequired);
      setSetupLocal(status.setupLocal);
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
      else await api.login(username, password);
      setAuthed(true);
    } catch (err: any) {
      setError(err.message);
    }
  }

  if (loading) return <Centered>Loading…</Centered>;
  if (authed) return <>{children}</>;

  return (
    <Centered>
      <form onSubmit={submit} className="w-80 space-y-3 rounded-lg border border-neutral-800 bg-neutral-900 p-6">
        <h1 className="text-xl font-semibold text-neutral-100">
          {setupRequired ? "Set your password" : "Sign in"}
        </h1>
        {setupRequired && (
          <p className="text-sm text-neutral-400">
            Enter the username (default <code>aon0829</code>), the setup code from the server log (Unraid: Docker &gt;
            AppForge-Hub &gt; Logs) and a new password of at least 12 characters. The code works once.
          </p>
        )}
        {setupRequired && !setupLocal && (
          <p className="text-sm text-amber-400">Setup works only from your local network.</p>
        )}
        <input
          className="w-full rounded border border-neutral-700 bg-neutral-800 px-3 py-2 text-neutral-100"
          placeholder="Username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoFocus
        />
        {setupRequired && (
          <input
            className="w-full rounded border border-neutral-700 bg-neutral-800 px-3 py-2 text-neutral-100"
            placeholder="Setup code"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        )}
        <input
          className="w-full rounded border border-neutral-700 bg-neutral-800 px-3 py-2 text-neutral-100"
          placeholder={setupRequired ? "New password" : "Password"}
          type="password"
          autoComplete={setupRequired ? "new-password" : "current-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {setupRequired && (
          <input
            className="w-full rounded border border-neutral-700 bg-neutral-800 px-3 py-2 text-neutral-100"
            placeholder="Repeat new password"
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
        )}
        {error && <p className="text-sm text-red-400">{error}</p>}
        <button className="w-full rounded bg-violet-600 px-3 py-2 font-medium text-white hover:bg-violet-500">
          {setupRequired ? "Save and sign in" : "Sign in"}
        </button>
      </form>
    </Centered>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-neutral-950">{children}</div>
  );
}
