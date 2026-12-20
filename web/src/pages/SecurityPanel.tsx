import { useEffect, useState } from "react";
import { api, type Security } from "../lib/api";

const input = "w-full rounded border border-neutral-700 bg-neutral-800 px-3 py-2 text-neutral-100";
const secondary = "rounded bg-neutral-800 px-4 py-2 font-medium text-neutral-200 hover:bg-neutral-700";

/**
 * The hub account's second step with an authenticator app (AoN Sign-In 2.0.1, section 12) and its single sign-on
 * link (S-OIDC-8). Turning it off, new backup codes and the single sign-on link ask for the password and a code.
 */
export function SecurityPanel() {
  const [security, setSecurity] = useState<Security | null>(null);
  const [enrol, setEnrol] = useState<{ secret: string; qr: string | null } | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState<string[] | null>(null);
  const [msg, setMsg] = useState("");

  const reload = () => api.security().then(setSecurity).catch((e) => setMsg(e.message));

  useEffect(() => {
    // The answer of a single sign-on link round-trip comes back as /settings?sso_link=<message>.
    const link = new URLSearchParams(window.location.search).get("sso_link");
    if (link) {
      setMsg(link);
      window.history.replaceState(null, "", window.location.pathname);
    }
    reload();
  }, []);

  async function run(fn: () => Promise<void>) {
    setMsg("");
    try {
      await fn();
    } catch (err: any) {
      setMsg(err.message);
    }
  }

  const withProof = (fn: () => Promise<void>) =>
    run(async () => {
      await fn();
      setPassword("");
      setCode("");
      reload();
    });

  if (!security) return null;

  return (
    <div className="mx-auto max-w-xl space-y-3 px-8 pb-8">
      <h2 className="text-xl font-semibold">Second step</h2>
      {!security.totp && !enrol && (
        <>
          <p className="text-sm text-neutral-400">
            Off. With it on, signing in asks for a code from an authenticator app (Aegis, 2FAS, Google Authenticator and
            others) after the password.
          </p>
          <button
            className={secondary}
            onClick={() =>
              run(async () => {
                setBackup(null);
                setEnrol(await api.twoStepBegin());
                setCode("");
              })
            }
          >
            Set up an authenticator app
          </button>
        </>
      )}
      {enrol && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              const r = await api.twoStepEnable(code);
              setEnrol(null);
              setCode("");
              setBackup(r.backupCodes);
              reload();
            });
          }}
        >
          <p className="text-sm text-neutral-300">Scan the code with the app, or type the key in. Then enter the 6-digit code it shows.</p>
          {enrol.qr && <div className="w-52 bg-white" dangerouslySetInnerHTML={{ __html: enrol.qr }} />}
          <p className="text-sm text-neutral-300">
            Key: <code className="select-all">{enrol.secret}</code>
          </p>
          <input className={input} placeholder="Code from the app" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          <div className="flex gap-2">
            <button className="rounded bg-violet-600 px-4 py-2 font-medium text-white hover:bg-violet-500">Turn on</button>
            <button type="button" className={secondary} onClick={() => setEnrol(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {backup && (
        <div className="space-y-2">
          <p className="text-sm text-neutral-300">
            <strong>Backup codes.</strong> Each works once, in place of a code from the app. Keep them somewhere safe: they
            are shown only now.
          </p>
          <pre className="rounded bg-neutral-900 p-3 text-sm">{backup.join("\n")}</pre>
          <button className={secondary} onClick={() => setBackup(null)}>
            I have saved them
          </button>
        </div>
      )}
      {security.totp && (
        <div className="space-y-3">
          <p className="text-sm text-neutral-400">
            On. {security.backupCodesLeft} backup code{security.backupCodesLeft === 1 ? "" : "s"} left.
            {security.backupCodesLeft < 3 ? " Make a new set soon." : ""}
          </p>
          <input className={input} type="password" placeholder="Password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <input className={input} placeholder="Code from the app (or a backup code)" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <button className={secondary} onClick={() => withProof(async () => setBackup((await api.backupCodes(password, code)).backupCodes))}>
              New backup codes
            </button>
            <button className={secondary} onClick={() => withProof(async () => (await api.twoStepDisable(password, code), setMsg("The second step is off.")))}>
              Turn off
            </button>
          </div>
          {security.ssoEnabled && (
            <div className="space-y-2 pt-2">
              <p className="text-sm text-neutral-400">
                Single sign-on: {security.ssoBound ? "linked to this account." : "not linked."} Linking needs the password and a
                current code from the app (not a backup code), in a session signed in with the password.
              </p>
              {security.ssoBound ? (
                <button className={secondary} onClick={() => withProof(async () => (await api.ssoUnlink(password, code), setMsg("Single sign-on is no longer linked.")))}>
                  Remove the single sign-on link
                </button>
              ) : (
                <button className={secondary} onClick={() => run(async () => void (window.location.href = (await api.ssoLink(password, code)).url))}>
                  Link single sign-on to this account
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {msg && <p className="text-sm text-neutral-300">{msg}</p>}
    </div>
  );
}
