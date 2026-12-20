// Sign-in routes of the hub (AoN Sign-In Spec 1.0.1). Helpers and rule notes: ../auth/signin.ts.
import type { FastifyInstance } from "fastify";
import { db } from "../db/index.js";
import {
  clientOf,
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

const { checkPolicy, hashPassword, verify, verifyDummy, limitKey, SetupBusyError } = signin;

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
    return { setupRequired: unclaimedCount() > 0, setupLocal: clientOf(req).local };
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
    limiter.success(key);
    reply.header("set-cookie", startSession(req, user.id));
    logSignin("sign-in ok", user.username, client);
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    reply.header("set-cookie", endSession(req));
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const user = sessionUser(req);
    if (!user) return reply.code(401).send({ error: "Not authenticated" });
    return { username: user.username };
  });
}
