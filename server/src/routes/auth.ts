// Sign-in routes of the hub (AoN Sign-In Spec 2.0.1). Helpers and rule notes: ../auth/signin.ts, the second
// step in ../auth/secondStep.ts and single sign-on in ../auth/sso.ts.
import type { FastifyInstance, FastifyReply } from "fastify";
import QRCode from "qrcode";
import { db } from "../db/index.js";
import {
  clientOf,
  cookie,
  endSession,
  ensureSetupCode,
  limiter,
  logSignin,
  sessionUser,
  setup,
  signin,
  startSession,
  unclaimedCount,
} from "../auth/signin.js";
import * as second from "../auth/secondStep.js";
import * as sso from "../auth/sso.js";

const {
  checkPolicy,
  hashPassword,
  verify,
  verifyDummy,
  limitKey,
  SetupBusyError,
  StepBusyError,
  StepEndedError,
  PendingFullError,
  OIDCError,
  OIDC_STATE_TTL,
  SSO_LIMIT_NAME,
  ssoNeedsSecondStep,
} = signin;

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: string;
}

/** The server's message for a refused new password (S-PASS-4), or null when it is allowed. */
function policyError(pw: unknown): string | null {
  if (typeof pw !== "string" || !pw) return "A password is required.";
  const err = checkPolicy(pw);
  return err ? `Password: ${err.message}.` : null;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function authRoutes(app: FastifyInstance) {
  // What the sign-in page needs to know. Never includes the setup code or the username (S-SETUP-3, S-RATE-3).
  // The Docker health check calls this every 30 s, so a reset-password run shows a new code soon (S-SETUP-7).
  app.get("/api/auth/status", async (req) => {
    ensureSetupCode();
    return { setupRequired: unclaimedCount() > 0, setupLocal: clientOf(req).local, ssoEnabled: sso.enabled() };
  });

  // First login (S-SETUP-*): the account with no password is claimed with the setup code from the log, only
  // from the local network (S-SETUP-6). The code is used up only when the new password is saved (S-SETUP-9).
  app.post<{ Body: { username?: unknown; code?: unknown; password?: unknown; repeat?: unknown } }>(
    "/api/auth/setup",
    async (req, reply) => {
      ensureSetupCode();
      const { username, code, password, repeat } = req.body || {};
      if (unclaimedCount() === 0) return reply.code(400).send({ error: "This hub is already set up. Sign in instead." });
      const { client, local } = clientOf(req);
      if (!local) {
        logSignin("setup refused", username, client, "not local");
        return reply.code(403).send({ error: "Setup is only possible from your local network." });
      }
      if (typeof username !== "string" || typeof code !== "string" || !username || !code) {
        return reply.code(400).send({ error: "Username and setup code are required." });
      }
      const key = limitKey(client, username);
      if (limiter.blocked(key)) {
        logSignin("setup refused", username, client, "rate-limited");
        return reply.code(429).send({ error: "Too many failed tries. Try again in 15 minutes." });
      }
      const user = db
        .prepare("SELECT id, username FROM users WHERE username = ? AND password_hash = ''")
        .get(username) as { id: number; username: string } | undefined;
      if (!user) {
        limiter.fail(key);
        logSignin("setup failed", username, client, "no such account waiting");
        return reply.code(401).send({ error: "Wrong username or setup code." });
      }
      let claimed: boolean;
      try {
        claimed = await setup.use(code, async () => {
          const bad = policyError(password);
          if (bad) throw new HttpError(400, bad);
          if (password !== repeat) throw new HttpError(400, "The two passwords do not match.");
          const hash = await hashPassword(password as string);
          const r = db
            .prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ''")
            .run(hash, user.id);
          if (r.changes !== 1) throw new HttpError(409, "This account was claimed already.");
          db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
        });
      } catch (err) {
        // Not a wrong try: the code stays valid and the limiter does not count it.
        if (err instanceof SetupBusyError) {
          return reply.code(409).send({ error: "Another setup is running. Try again in a moment." });
        }
        if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
        req.log.error({ err }, "setup failed");
        return reply.code(500).send({ error: "Could not save the password." });
      }
      if (!claimed) {
        limiter.fail(key);
        logSignin("setup failed", username, client, "wrong code");
        return reply.code(401).send({ error: "Wrong username or setup code." });
      }
      limiter.success(key);
      reply.header("set-cookie", startSession(req, user.id));
      logSignin("setup ok", user.username, client);
      return { ok: true };
    }
  );

  app.post<{ Body: { username?: unknown; password?: unknown } }>("/api/auth/login", async (req, reply) => {
    ensureSetupCode();
    const { username, password } = req.body || {};
    if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
      return reply.code(400).send({ error: "Username and password are required." });
    }
    const { client } = clientOf(req);
    const key = limitKey(client, username);
    if (limiter.blocked(key)) {
      logSignin("sign-in refused", username, client, "rate-limited");
      return reply.code(429).send({ error: "Too many failed sign-ins. Try again in 15 minutes." });
    }
    const user = db.prepare("SELECT id, username, password_hash, role FROM users WHERE username = ?").get(username) as
      | UserRow
      | undefined;
    let result = { ok: false, needsRehash: false };
    // S-PASS-5: an unknown user, or one with no password yet, costs the same time as a real check.
    if (user && user.password_hash) result = await verify(password, user.password_hash);
    else await verifyDummy(password);
    if (!result.ok || !user) {
      limiter.fail(key);
      const reason = user ? (user.password_hash ? "wrong password" : "no password yet") : "unknown user";
      logSignin("sign-in failed", username, client, reason);
      return reply.code(401).send({ error: "Invalid username or password" }); // S-RATE-3: same answer for every case
    }
    // S-PASS-3: move bcrypt hashes from hub 0.1.x (and weaker argon2id) to the current argon2id settings.
    if (result.needsRehash) {
      db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?").run(
        await hashPassword(password),
        user.id,
        user.password_hash
      );
    }
    // S-2FA-5: with the second step on, a right password makes no session yet but a pending step (5 minutes,
    // token in an HttpOnly cookie). The right password counts as a try and the counter is cleared only after a
    // right code, so knowing the password does not give unlimited code guesses.
    const full = second.userById(user.id);
    if (second.isOn(full)) {
      limiter.fail(key);
      try {
        reply.header("set-cookie", second.beginStep(req, full!));
      } catch (err) {
        if (err instanceof PendingFullError) return reply.code(503).send({ error: "Too many sign-ins are waiting. Try again in a few minutes." });
        throw err;
      }
      logSignin("sign-in password ok, waiting for the second step", user.username, client);
      return { secondStep: true };
    }
    limiter.success(key);
    reply.header("set-cookie", startSession(req, user.id));
    logSignin("sign-in ok", user.username, client);
    return { ok: true };
  });

  // The second step of a sign-in that waits for one (S-2FA-5): an authenticator code or a backup code. A wrong
  // code counts toward the limiter for this client address and the account's name; after 5 wrong codes (or 5
  // minutes) the password is needed again. A right code clears the counter and makes the session.
  app.post<{ Body: { code?: unknown } }>("/api/auth/login/code", async (req, reply) => {
    const token = req.cookies?.[second.STEP_COOKIE] ?? "";
    const pending = second.parsePending(second.steps.peek(token));
    const { client } = clientOf(req);
    const ended = (msg: string) => reply.header("set-cookie", second.endStepCookie(req)).code(401).send({ error: msg, stepEnded: true });
    if (!pending) return ended("That sign-in has ended. Enter your password again.");
    const user = second.userById(pending.id);
    if (!user || !second.isOn(user)) {
      second.steps.end(token);
      return ended("That sign-in has ended. Enter your password again.");
    }
    const key = limitKey(client, user.username);
    if (limiter.blocked(key)) {
      logSignin("second step refused", user.username, client, "rate-limited");
      return reply.code(429).send({ error: "Too many failed tries. Try again in 15 minutes." });
    }
    const code = req.body?.code;
    let used: second.CodeKind | null = null;
    let result;
    try {
      result = await second.steps.check(token, (who) => {
        const p = second.parsePending(who);
        used = p && typeof code === "string" ? second.checkCode(p.id, code) : null;
        return used !== null;
      });
    } catch (err) {
      if (err instanceof StepBusyError) return reply.code(409).send({ error: "That code is being checked. Try again in a moment." });
      if (err instanceof StepEndedError) return ended("That sign-in has ended. Enter your password again.");
      throw err;
    }
    if (!result.ok) {
      limiter.fail(key);
      logSignin("second step failed", user.username, client, "wrong code");
      if (second.steps.peek(token) === null) return ended("Too many wrong codes. Enter your password again.");
      return reply.code(401).send({ error: "That code is not right." });
    }
    limiter.success(key);
    reply.header("set-cookie", second.endStepCookie(req));
    reply.header("set-cookie", startSession(req, user.id, pending.kind));
    if (used === "backup code") logSignin("backup code used", user.username, client);
    logSignin(`sign-in ok (second step: ${used})`, user.username, client);
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    reply.header("set-cookie", endSession(req));
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const user = sessionUser(req);
    if (!user) return reply.code(401).send({ error: "Not authenticated" });
    const full = second.userById(user.id)!;
    return {
      username: user.username,
      security: {
        sessionKind: user.kind,
        totp: second.isOn(full),
        backupCodesLeft: second.backupCodesLeft(full),
        ssoBound: Boolean(full.oidc_key),
        ssoEnabled: sso.enabled(),
      },
    };
  });

  // ---- The account's own second step (S-2FA-2 to S-2FA-4, S-2FA-7) ------------------------------------

  /** The signed-in account, or null after answering 401. */
  function account(req: Parameters<typeof sessionUser>[0], reply: FastifyReply) {
    const s = sessionUser(req);
    const user = s && second.userById(s.id);
    if (!s || !user) {
      reply.code(401).send({ error: "Not authenticated" });
      return null;
    }
    return { session: s, user };
  }

  // Step 1 of turning it on: a new secret, shown once as text and as a QR code of its otpauth:// address.
  app.post("/api/auth/2fa/begin", async (req, reply) => {
    const a = account(req, reply);
    if (!a) return reply;
    if (second.isOn(a.user)) return reply.code(409).send({ error: "The second step is already on." });
    const { secret, uri } = second.beginEnrolment(a.user);
    let qr: string | null = null;
    try {
      qr = await QRCode.toString(uri, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
    } catch {
      /* the secret can still be typed in */
    }
    return { secret, uri, qr };
  });

  // Step 2: the first working code turns it on; the backup codes are shown once.
  app.post<{ Body: { code?: unknown } }>("/api/auth/2fa/enable", async (req, reply) => {
    const a = account(req, reply);
    if (!a) return reply;
    const codes = second.confirmEnrolment(a.user, req.body?.code);
    if (!codes) return reply.code(400).send({ error: "That code is not right. Check the time on your phone and try the next code." });
    logSignin("second step turned on", a.user.username, clientOf(req).client);
    return { backupCodes: codes };
  });

  // Turning it off needs the password and a current code or a backup code (S-2FA-3).
  app.post<{ Body: { password?: unknown; code?: unknown } }>("/api/auth/2fa/disable", async (req, reply) => {
    const a = account(req, reply);
    if (!a) return reply;
    if (!second.isOn(a.user)) return reply.code(409).send({ error: "The second step is not on." });
    // The admin's single sign-on depends on it (S-OIDC-8): remove the single sign-on link first.
    if (a.user.oidc_key) return reply.code(409).send({ error: "Remove the single sign-on link first." });
    const proof = await second.proveOwner(req, a.user, req.body);
    if ("error" in proof) return reply.code(proof.status).send({ error: proof.error });
    second.turnOff(a.user.id);
    logSignin("second step turned off", a.user.username, clientOf(req).client);
    return { ok: true };
  });

  // A new set of 10 backup codes replaces the old one (S-2FA-4), with the same proof as turning it off.
  app.post<{ Body: { password?: unknown; code?: unknown } }>("/api/auth/2fa/backup-codes", async (req, reply) => {
    const a = account(req, reply);
    if (!a) return reply;
    if (!second.isOn(a.user)) return reply.code(409).send({ error: "The second step is not on." });
    const proof = await second.proveOwner(req, a.user, req.body);
    if ("error" in proof) return reply.code(proof.status).send({ error: proof.error });
    const codes = second.newBackupCodes(a.user);
    logSignin("new set of backup codes made", a.user.username, clientOf(req).client);
    return { backupCodes: codes };
  });

  // ---- Single sign-on (S-OIDC-1 to S-OIDC-10) ----------------------------------------------------------
  // Every route answers 404 while single sign-on is not set up. Start and callback count toward the limiter under
  // the client address and "(single sign-on)", and are logged by kind only (never a code, state or token).

  const SHOWN: Record<string, string> = {
    provider: "The provider turned the sign-in down.",
    state: "That sign-in took too long or was not started here. Try again.",
    binding: "That sign-in was started in another browser. Try again here.",
  };
  const toLogin = (reply: FastifyReply, message: string) => reply.redirect(`/?sso_error=${encodeURIComponent(message)}`, 302);
  const toSettings = (reply: FastifyReply, message: string) => reply.redirect(`/settings?sso_link=${encodeURIComponent(message)}`, 302);
  const ssoOff = (reply: FastifyReply) => reply.code(404).send({ error: "Single sign-on is not set up." });

  // Sends the browser to the provider, with the binding cookie that ties the answer to this browser (S-OIDC-3).
  app.get("/api/auth/oidc/start", async (req, reply) => {
    if (!sso.enabled()) return ssoOff(reply);
    const { client } = clientOf(req);
    const key = limitKey(client, SSO_LIMIT_NAME);
    if (limiter.blocked(key)) return toLogin(reply, "Too many failed sign-ins. Try again in 15 minutes.");
    let begun;
    try {
      begun = (await sso.getProvider()).oidc.start();
    } catch (err: any) {
      if (!(err instanceof OIDCError)) throw err;
      limiter.fail(key);
      logSignin("single sign-on could not start", SSO_LIMIT_NAME, client, err.kind);
      return toLogin(reply, "Single sign-on is not available right now.");
    }
    reply.header("set-cookie", cookie(req, sso.BINDING_COOKIE, begun.binding, OIDC_STATE_TTL));
    return reply.redirect(begun.url, 302);
  });

  // The provider's answer: a sign-in (S-OIDC-4 to S-OIDC-8, S-OIDC-10) or a hand-bind round-trip (S-OIDC-8).
  app.get("/api/auth/oidc/callback", async (req, reply) => {
    if (!sso.enabled()) return ssoOff(reply);
    const { client } = clientOf(req);
    const key = limitKey(client, SSO_LIMIT_NAME);
    const binding = req.cookies?.[sso.BINDING_COOKIE] ?? "";
    reply.header("set-cookie", cookie(req, sso.BINDING_COOKIE, "", 0));
    if (limiter.blocked(key)) return toLogin(reply, "Too many failed sign-ins. Try again in 15 minutes.");
    let cb;
    let claims;
    try {
      ({ cb, claims } = await sso.finish(req.query as Record<string, unknown>, binding));
    } catch (err: any) {
      if (!(err instanceof OIDCError)) throw err;
      limiter.fail(key);
      logSignin("single sign-on failed", SSO_LIMIT_NAME, client, err.kind);
      return toLogin(reply, SHOWN[err.kind] || "Single sign-on failed. Try again.");
    }
    if (cb.link) {
      // Hand bind: only for the session that started it; makes no session and changes none.
      const why = sso.bindByHand(cb.link, sessionUser(req)?.id, claims);
      const name = second.userById(Number(cb.link))?.username ?? `#${cb.link}`;
      if (why) {
        limiter.fail(key);
        logSignin("single sign-on bind refused", name, client, why);
        return toSettings(reply, `Single sign-on was not linked: ${why}.`);
      }
      limiter.success(key);
      logSignin("single sign-on bound by hand", name, client);
      return toSettings(reply, "Single sign-on is linked to this account.");
    }
    const user = sso.boundAccount(claims);
    if (!user) {
      // The hub makes no account from single sign-on and never matches one by name (S-OIDC-7, S-OIDC-8).
      limiter.fail(key);
      logSignin("single sign-on refused", String(claims.claims.preferred_username ?? ""), client, "no account bound to this sign-in");
      return toLogin(reply, "This sign-in is not linked to the hub's account. Sign in with the password and link it in Settings.");
    }
    if (ssoNeedsSecondStep(user.role === "admin", sso.config().providerTwoFactor)) {
      // The hub's own second step still runs, unless the provider is known to ask for its second factor.
      if (!second.isOn(user)) {
        limiter.fail(key);
        logSignin("single sign-on refused", user.username, client, "account without the second step");
        return toLogin(reply, "Turn on the second step for this account, or sign in with the password.");
      }
      const accountKey = limitKey(client, user.username);
      if (limiter.blocked(accountKey)) return toLogin(reply, "Too many failed sign-ins. Try again in 15 minutes.");
      try {
        reply.header("set-cookie", second.beginStep(req, user, "sso"));
      } catch (err) {
        if (err instanceof PendingFullError) return toLogin(reply, "Too many sign-ins are waiting. Try again in a few minutes.");
        throw err;
      }
      limiter.fail(accountKey); // counted like the password step (S-2FA-5)
      limiter.success(key);
      logSignin("single sign-on ok, waiting for the second step", user.username, client);
      return reply.redirect("/?second_step=1", 302);
    }
    limiter.success(key);
    reply.header("set-cookie", startSession(req, user.id, "sso"));
    logSignin("single sign-on ok", user.username, client);
    return reply.redirect("/", 302);
  });

  /** The signed-in admin of a password session (S-OIDC-8: never an SSO session), or null after answering. */
  function passwordAdmin(req: Parameters<typeof sessionUser>[0], reply: FastifyReply) {
    const a = account(req, reply);
    if (!a) return null;
    if (a.user.role !== "admin") {
      reply.code(403).send({ error: "Only an admin account binds single sign-on by hand." });
      return null;
    }
    if (a.session.kind !== "password") {
      reply.code(403).send({ error: "Sign in with your password (not single sign-on) to change this." });
      return null;
    }
    return a.user;
  }

  // Hand bind, step 1 (S-OIDC-8): password plus a current authenticator code (a backup code is not enough; the
  // second step must be on). Answers the provider address the page then opens; the callback binds.
  app.post<{ Body: { password?: unknown; code?: unknown } }>("/api/auth/oidc/link", async (req, reply) => {
    if (!sso.enabled()) return ssoOff(reply);
    const user = passwordAdmin(req, reply);
    if (!user) return reply;
    if (user.oidc_key) return reply.code(409).send({ error: "Single sign-on is already linked to this account." });
    if (!second.isOn(user)) return reply.code(409).send({ error: "Turn on the second step first." });
    const proof = await second.proveOwner(req, user, req.body, { backupOk: false });
    if ("error" in proof) return reply.code(proof.status).send({ error: proof.error });
    const { client } = clientOf(req);
    const key = limitKey(client, SSO_LIMIT_NAME);
    if (limiter.blocked(key)) return reply.code(429).send({ error: "Too many failed sign-ins. Try again in 15 minutes." });
    let begun;
    try {
      begun = (await sso.getProvider()).oidc.startLink(String(user.id));
    } catch (err: any) {
      if (!(err instanceof OIDCError)) throw err;
      limiter.fail(key);
      logSignin("single sign-on link could not start", user.username, client, err.kind);
      return reply.code(502).send({ error: "Single sign-on is not available right now." });
    }
    reply.header("set-cookie", cookie(req, sso.BINDING_COOKIE, begun.binding, OIDC_STATE_TTL));
    logSignin("single sign-on link started", user.username, client);
    return { url: begun.url };
  });

  // Removing the bind: password plus a current authenticator code, logged (S-OIDC-8).
  app.post<{ Body: { password?: unknown; code?: unknown } }>("/api/auth/oidc/unlink", async (req, reply) => {
    if (!sso.enabled()) return ssoOff(reply);
    const user = passwordAdmin(req, reply);
    if (!user) return reply;
    if (!user.oidc_key) return reply.code(409).send({ error: "Single sign-on is not linked to this account." });
    const proof = await second.proveOwner(req, user, req.body, { backupOk: false });
    if ("error" in proof) return reply.code(proof.status).send({ error: proof.error });
    db.prepare("UPDATE users SET oidc_key = NULL WHERE id = ?").run(user.id);
    logSignin("single sign-on unlinked by hand", user.username, clientOf(req).client);
    return { ok: true };
  });
}
