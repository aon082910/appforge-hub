// AppForge Hub's use of the AoN Sign-In Spec 2.0.1 (vendored module in server/lib/aon-signin).
// Everything about who is signed in to the hub lives here: trusted proxies, the first-login setup code,
// the sign-in rate limit, sessions and the cross-site write check. The second step is in secondStep.ts and
// single sign-on in sso.ts. Rule IDs (S-...) point at the spec.
import type { IncomingMessage } from "node:http";
import { db } from "../db/index.js";
import { signin, type RequestInfo } from "./aon-signin.js";

export { signin };

const { Proxies, SetupCode, Limiter, fromNode, newToken, hashToken, sessionCookie, SESSION_MAX_AGE } = signin;

// S-NET-1: TRUSTED_PROXIES, empty by default. Forwarding headers from any other peer are ignored, so
// cloudflared on the Unraid host (connecting from 127.0.0.1 or 172.17.x) never makes a request local.
const parsed = Proxies.parse(process.env.TRUSTED_PROXIES);
export const proxies = parsed.proxies;
if (parsed.bad.length) {
  console.log(`AppForge-Hub: TRUSTED_PROXIES entries ignored (not an IP or CIDR): ${parsed.bad.join(", ")}`);
}

// Extra full origins that may write with the session cookie (CORS_ORIGINS, S-CSRF-8). The hub's old name
// APPFORGE_CORS_ORIGIN is still read, but only when CORS_ORIGINS is empty.
export const corsOrigins = ([process.env.CORS_ORIGINS, process.env.APPFORGE_CORS_ORIGIN].map((v) => String(v ?? "").trim()).find(Boolean) ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// S-ACCT-1: the first account's username. Used only when the database has no account yet.
export const AUTH_USERNAME = (process.env.AUTH_USERNAME || "").trim() || "aon0829";

// S-SETUP-2..9: one code at a time, printed only to the log. No method returns it (S-SETUP-8).
export const setup = new SetupCode(
  (code) => {
    console.log(
      `AppForge-Hub: first login setup code ${code} (enter it on the sign-in page from your local network; it works once)`
    );
  },
  { start: false }
);

// S-RATE-1: sign-in and setup failures, per client address and username.
export const limiter = new Limiter();

export const COOKIE_NAME = "appforge_session";

/** A new install gets the AUTH_USERNAME admin with no password (S-ACCT-1, S-ACCT-2). */
export function seedFirstAccount() {
  const n = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  if (n > 0) return;
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, '', 'admin')").run(AUTH_USERNAME);
  console.log(`AppForge-Hub: created the account "${AUTH_USERNAME}" with no password; claim it with the setup code below.`);
}

/** Accounts with no password yet. Read from the database every time, never cached (S-SETUP-7). */
export function unclaimedCount(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM users WHERE password_hash = ''").get() as { n: number }).n;
}

/**
 * Makes and logs a new setup code when an account waits for one and no code is waiting. Called at start,
 * by /api/auth/status (the Docker health check, every 30 s) and by the sign-in and setup routes, so a
 * reset-password run from another process shows a new code in this server's log.
 */
export function ensureSetupCode() {
  if (unclaimedCount() > 0) setup.ensure();
}

/** Request facts from the socket, never from a framework "trust proxy" setting. */
export function info(req: { raw: IncomingMessage }): RequestInfo {
  return fromNode(req.raw);
}

export function clientOf(req: { raw: IncomingMessage }) {
  return proxies.clientOf(info(req));
}

export function isHttps(req: { raw: IncomingMessage }) {
  return proxies.isHttps(info(req));
}

// ---- Sessions (S-SESS-*) ------------------------------------------------------------------------

const now = () => Math.floor(Date.now() / 1000);

export interface SessionUser {
  id: number;
  username: string;
  role: string;
  tokenHash: string;
  /** How the session was made (S-OIDC-8: binding single sign-on needs a password session). */
  kind: "password" | "sso";
}

/** A Set-Cookie for another cookie of the hub (HttpOnly, SameSite=Lax, Secure over HTTPS); maxAge 0 removes it. */
export function cookie(req: { raw: IncomingMessage }, name: string, value: string, maxAge: number): string {
  return sessionCookie(name, value, isHttps(req), maxAge);
}

/**
 * A new random token at every sign-in (S-SESS-5); only its SHA-256 is stored (S-SESS-3). Returns Set-Cookie.
 * kind: "password" (with or without the second step) or "sso".
 */
export function startSession(req: { raw: IncomingMessage }, userId: number, kind: "password" | "sso" = "password"): string {
  const token = newToken();
  const t = now();
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(t);
  db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?)").run(
    hashToken(token),
    userId,
    t,
    t + SESSION_MAX_AGE,
    kind
  );
  return sessionCookie(COOKIE_NAME, token, isHttps(req), SESSION_MAX_AGE);
}

/** Ends the session in the cookie, if any. Returns the Set-Cookie that deletes the cookie. */
export function endSession(req: { raw: IncomingMessage; cookies?: Record<string, string | undefined> }): string {
  const token = req.cookies?.[COOKIE_NAME];
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  return sessionCookie(COOKIE_NAME, "", isHttps(req), 0);
}

/** Whether a session, given by its stored hash, is still valid (S-SESS-4: sign-out and password changes end it). */
export function sessionAlive(tokenHash: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.password_hash != ''`
    )
    .get(tokenHash, now());
}

/** The signed-in user for this request, or null. The account must still exist and have a password. */
export function sessionUser(req: { cookies?: Record<string, string | undefined> }): SessionUser | null {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token || token.length > 128) return null;
  const h = hashToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.role, s.kind FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.password_hash != ''`
    )
    .get(h, now()) as { id: number; username: string; role: string; kind: string } | undefined;
  return row ? { ...row, kind: row.kind === "sso" ? "sso" : "password", tokenHash: h } : null;
}

/** S-LOG-1: sign-in results with time, username, client address and reason. Never passwords or codes. */
export function logSignin(event: string, username: unknown, client: string, reason?: string) {
  const extra = reason ? ` reason=${reason}` : "";
  console.log(
    `AppForge-Hub: ${new Date().toISOString()} ${event} user=${JSON.stringify(String(username ?? "").slice(0, 64))} client=${client}${extra}`
  );
}
