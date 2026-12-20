// Single sign-on with OpenID Connect (AoN Sign-In Spec 2.0.1, section 11, S-OIDC-*). Off until OIDC_ISSUER,
// OIDC_CLIENT_ID and OIDC_REDIRECT_URL are set (plus OIDC_CLIENT_SECRET for a confidential client): until then the
// sign-in page shows no button and the routes answer 404. The module does no HTTP; this file fetches the provider's
// discovery document and posts to its token endpoint, never following redirects.
//
// The hub has one account, its admin. A single sign-on reaches it only after the admin bound it by hand
// (S-OIDC-8: password plus a current authenticator code, in a password session). The hub never makes accounts
// from single sign-on and never matches one by name.
import { db } from "../db/index.js";
import { signin } from "./signin.js";
import { userById, type UserRow } from "./secondStep.js";
import type { OIDC as OIDCClient, OIDCClaims } from "./aon-signin.js";

const { OIDC, OIDCError, checkDiscovery, idTokenFrom } = signin;
export { OIDCError };

export const BINDING_COOKIE = "appforge_oidc";
const DISCOVERY_MAX_AGE = 6 * 60 * 60 * 1000;

const yes = (v: unknown) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());

export function config() {
  return {
    issuer: String(process.env.OIDC_ISSUER ?? "").trim(),
    clientId: String(process.env.OIDC_CLIENT_ID ?? "").trim(),
    clientSecret: String(process.env.OIDC_CLIENT_SECRET ?? ""),
    redirectUrl: String(process.env.OIDC_REDIRECT_URL ?? "").trim(),
    // S-OIDC-8, S-OIDC-10: on only when this app's client at the provider requires the provider's second factor
    // (Authelia: authorization_policy: two_factor). Then the admin's SSO sign-in skips the hub's own second step.
    providerTwoFactor: yes(process.env.OIDC_PROVIDER_2FA),
  };
}

export function enabled(): boolean {
  const c = config();
  return Boolean(c.issuer && c.clientId && c.redirectUrl);
}

// One OIDC object for the life of the process (it keeps the pending sign-ins); its authorization endpoint comes
// from discovery, read again after DISCOVERY_MAX_AGE.
let provider: { oidc: OIDCClient; tokenEndpoint: string; loadedAt: number } | null = null;

async function getJSON(url: string, init: RequestInit) {
  const r = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    /* not JSON */
  }
  return { ok: r.ok, status: r.status, body };
}

/** The checked provider (S-OIDC-6). Throws OIDCError("discovery") when it cannot be read or does not pass. */
export async function getProvider() {
  const c = config();
  if (provider && Date.now() - provider.loadedAt < DISCOVERY_MAX_AGE) return provider;
  let doc: any;
  try {
    const r = await getJSON(`${c.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    doc = r.body;
  } catch {
    throw new OIDCError("discovery");
  }
  checkDiscovery(c.issuer, doc);
  if (provider) {
    provider.oidc.authorizationEndpoint = doc.authorization_endpoint;
    provider.tokenEndpoint = doc.token_endpoint;
    provider.loadedAt = Date.now();
  } else {
    provider = {
      oidc: new OIDC({ issuer: c.issuer, clientId: c.clientId, redirectUrl: c.redirectUrl, authorizationEndpoint: doc.authorization_endpoint }),
      tokenEndpoint: doc.token_endpoint,
      loadedAt: Date.now(),
    };
  }
  return provider;
}

/** Reads the discovery document at start, so a wrong setting shows in the log early. Never fails the start. */
export async function warmUp(): Promise<void> {
  if (!enabled()) {
    console.log("AppForge-Hub: single sign-on is off (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URL are not all set).");
    return;
  }
  try {
    await getProvider();
    console.log(`AppForge-Hub: single sign-on is on (provider ${config().issuer}).`);
  } catch (err: any) {
    console.log(`AppForge-Hub: single sign-on provider could not be read (${err?.kind || "error"}); will try again at the next sign-in.`);
  }
}

/**
 * The provider's answer (S-OIDC-4, S-OIDC-5): checks the callback, trades the code at the token endpoint and checks
 * the ID token. Throws OIDCError (log its kind only, never the values, S-LOG-1).
 */
export async function finish(query: Record<string, unknown>, binding: string) {
  const p = await getProvider();
  const cb = p.oidc.callback(query, binding);
  const form = p.oidc.tokenForm(cb);
  const secret = config().clientSecret;
  if (secret) form.set("client_secret", secret); // client_secret_post
  let r;
  try {
    r = await getJSON(p.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
  } catch {
    throw new OIDCError("token");
  }
  if (!r.ok) throw new OIDCError("token");
  const claims = p.oidc.checkIDToken(idTokenFrom(r.body), cb);
  return { cb, claims };
}

/** The account bound to the ID token's key, if any (S-OIDC-7). */
export function boundAccount(claims: OIDCClaims): UserRow | undefined {
  const row = db.prepare("SELECT id FROM users WHERE oidc_key = ?").get(claims.key) as { id: number } | undefined;
  return row ? userById(row.id) : undefined;
}

/**
 * Hand bind (S-OIDC-8): binds the ID token's key to the account the link round-trip was started for, only if the
 * session making the callback is that account and neither it nor any other account has the key.
 * Returns "" on success or the reason for the log.
 */
export function bindByHand(linkAccount: string, sessionUserId: number | undefined, claims: OIDCClaims): string {
  if (String(sessionUserId ?? "") !== linkAccount) return "the callback came in another session";
  const user = userById(Number(linkAccount));
  if (!user) return "account removed";
  if (user.oidc_key) return "account already has single sign-on";
  try {
    const r = db.prepare("UPDATE users SET oidc_key = ? WHERE id = ? AND oidc_key IS NULL").run(claims.key, user.id);
    if (Number(r.changes) !== 1) return "account was bound meanwhile";
  } catch {
    return "that sign-in is already bound to another account";
  }
  return "";
}
