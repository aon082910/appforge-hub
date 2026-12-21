// Single sign-on with OpenID Connect (AoN Sign-In Spec 2.1.0, section 11, S-OIDC-*). Off until OIDC_ISSUER,
// OIDC_CLIENT_ID and OIDC_REDIRECT_URL are set (plus OIDC_CLIENT_SECRET for a confidential client): until then the
// sign-in page shows no button and the routes answer 404. The HTTP side (discovery, token request, answer limits)
// is the shared module's lib/aon-signin/sso.js (S-OIDC-11); this file keeps the account rule.
//
// The hub has one account, its admin. A single sign-on reaches it only after the admin bound it by hand
// (S-OIDC-8: password plus a current authenticator code, in a password session). The hub never makes accounts
// from single sign-on and never matches one by name.
import { db } from "../db/index.js";
import { userById, type UserRow } from "./secondStep.js";
import { SSO, ssoConfigFromEnv, signin, type OIDCClaims, type SSOClient } from "./aon-signin.js";

const { OIDCError } = signin;
export { OIDCError };

// The hub's own binding cookie name (S-OIDC-11): the module's default, aon_oidc, is shared by apps on one host.
export const BINDING_COOKIE = "appforge_oidc";

// One SSO client for the life of the process: it keeps the pending sign-ins and the discovery document.
// redirect_uri is OIDC_REDIRECT_URL, never built from the Host header (S-OIDC-9).
let client: SSOClient | null = null;
function current(): SSOClient {
  client ??= new SSO(ssoConfigFromEnv(), { cookie: BINDING_COOKIE });
  return client;
}

/** True when single sign-on is set up and its settings can work. */
export function enabled(): boolean {
  return current().enabled;
}

/** OIDC_PROVIDER_2FA (S-OIDC-8, S-OIDC-10): on only when this app's client at the provider requires its second factor. */
export function providerTwoFactor(): boolean {
  return current().providerTwoFactor;
}

/** Reads the discovery document at start, so a wrong setting shows in the log early. Never fails the start. */
export async function warmUp(): Promise<void> {
  const c = current();
  if (c.problem) {
    console.log(`AppForge-Hub: single sign-on is off: ${c.problem}.`);
    return;
  }
  if (!c.enabled) {
    console.log("AppForge-Hub: single sign-on is off (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URL are not all set).");
    return;
  }
  try {
    await c.discover();
    console.log(`AppForge-Hub: single sign-on is on (provider ${c.issuer}).`);
  } catch (err: any) {
    console.log(`AppForge-Hub: single sign-on provider could not be read (${err?.kind || "error"}); will try again at the next sign-in.`);
  }
}

/** Starts a sign-in, or a hand-bind round-trip for an account (S-OIDC-8). Returns { url, binding }; throws OIDCError. */
export function begin(account = "") {
  return current().begin(account);
}

/**
 * The provider's answer (S-OIDC-4, S-OIDC-5): checks the callback, trades the code at the token endpoint and checks
 * the ID token. Returns { claims, link }. Throws OIDCError (log its kind only, never the values, S-LOG-1).
 */
export function finish(query: Record<string, unknown>, binding: string) {
  return current().finish(query, binding);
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
