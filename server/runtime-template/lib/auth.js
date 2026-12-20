// appforge-auth: 2
// Sign-in for generated apps, following the AoN Sign-In Spec 1.0.1 (module in ./aon-signin, rule IDs S-...).
// Do not rewrite this file in an app; call it:
//
//   const auth = require('./lib/auth');
//   auth.install(app);   // after app.use(express.json()), before your own routes
//   app.get('/api/notes', auth.requireAuth, (req, res) => res.json(listNotes(req.user.id)));
//
// In the browser, use relative URLs ('api/notes', 'signin'): inside AppForge Hub the app is served
// under /preview/<id>/.
//
// What install(app) adds:
//   GET  signin                  ready-made sign-in and first-login page (relative links work under /preview/<id>/)
//   GET  api/auth/status         { setupRequired, setupLocal, registration, user }
//   POST api/auth/setup          { username, code, password, repeat }  first login with the setup code from the log
//   POST api/auth/login          { username, password }
//   POST api/auth/logout
//   GET  api/auth/me             { id, username, role } or 401
//   POST api/auth/password       { current, password, repeat }  change own password, ends other sessions
//   POST api/auth/register       { username, password, repeat }  only when an admin turned registration on
//   GET/POST api/auth/users, DELETE api/auth/users/:id, PUT api/auth/settings { registration }  admin only
// Tables: auth_users (id, username, password_hash, role, created_at), auth_sessions, auth_settings.
// Refer to users with auth_users(id). req.user is { id, username, role } on every request (null when signed out).
const path = require("path");
const db = require("./db");

const MODULE_DIR = path.join(__dirname, "aon-signin");
// Pure JavaScript parts. Loaded by path: inside AppForge Hub the app runs under Node's permission model,
// which blocks the native argon2 addon that index.js would load.
const { SetupCode, SetupBusyError } = require(path.join(MODULE_DIR, "setup.js"));
const { Proxies, fromNode } = require(path.join(MODULE_DIR, "net.js"));
const { newToken, hashToken, sessionCookie, SESSION_MAX_AGE } = require(path.join(MODULE_DIR, "session.js"));
const { Limiter, limitKey } = require(path.join(MODULE_DIR, "limit.js"));

const COOKIE = process.env.APP_SESSION_COOKIE || "app_session";
const AUTH_USERNAME = (process.env.AUTH_USERNAME || "").trim() || "aon0829";
const { proxies } = Proxies.parse(process.env.TRUSTED_PROXIES);
const corsOrigins = String(process.env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

// ---- Passwords: through the hub when the app runs inside AppForge Hub, else the module itself ----------

const viaHub = process.env.APPFORGE_SIGNIN_IPC === "1" && typeof process.send === "function";
let nextId = 1;
const pending = new Map();
if (viaHub) {
  // The hub checks every password for this app: without it the app cannot sign anyone in, so it stops too.
  process.on("disconnect", () => process.exit(0));
  process.on("message", (m) => {
    if (!m || m.aonSignin !== 1 || !pending.has(m.id)) return;
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error !== undefined) reject(new Error(m.error));
    else resolve(m.result);
  });
}
function hub(op, ...args) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    process.send({ aonSignin: 1, id, op, args }, (err) => {
      if (err) {
        pending.delete(id);
        reject(err);
      }
    });
  });
}
let local;
const mod = () => (local ??= require(path.join(MODULE_DIR, "index.js")));

/** S-PASS-4: null when allowed, else a message for the user. */
async function policyError(pw) {
  if (typeof pw !== "string" || !pw) return "a password is required";
  if (viaHub) return hub("policy", pw);
  return mod().checkPolicy(pw)?.message ?? null;
}
const hashPassword = (pw) => (viaHub ? hub("hash", pw) : mod().hashPassword(pw));
const verify = (pw, stored) => (viaHub ? hub("verify", pw, stored) : mod().verify(pw, stored));
const verifyDummy = (pw) => (viaHub ? hub("dummy", pw) : mod().verifyDummy(pw));

// ---- Storage --------------------------------------------------------------------------------------------

db.exec(`
CREATE TABLE IF NOT EXISTS auth_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
// S-ACCT-1, S-ACCT-2: the first account is AUTH_USERNAME, with no password until it is claimed.
if (db.prepare("SELECT COUNT(*) AS n FROM auth_users").get().n === 0) {
  db.prepare("INSERT INTO auth_users (username, password_hash, role) VALUES (?, '', 'admin')").run(AUTH_USERNAME);
}

const now = () => Math.floor(Date.now() / 1000);
const unclaimed = () => db.prepare("SELECT COUNT(*) AS n FROM auth_users WHERE password_hash = ''").get().n;
const registrationOn = () =>
  db.prepare("SELECT value FROM auth_settings WHERE key = 'registration'").get()?.value === "on"; // S-ACCT-4

// S-SETUP-2..9: the code goes only to the log (inside the hub: the hub's own Docker log).
const setup = new SetupCode(
  (code) => {
    if (viaHub) hub("setup-code", code).catch(() => {});
    else console.log(`First login setup code ${code} (enter it on the sign-in page from your local network; it works once)`);
  },
  { start: false }
);
// S-SETUP-7: the "has a password" state is read from the database on every auth request.
function ensureSetup() {
  if (unclaimed() > 0) setup.ensure();
}
const limiter = new Limiter(); // S-RATE-1

const info = (req) => fromNode(req);
const clientOf = (req) => proxies.clientOf(info(req));

function log(event, username, client, reason) {
  // S-LOG-1: never passwords, codes, tokens or cookies.
  console.log(`${new Date().toISOString()} ${event} user=${JSON.stringify(String(username ?? "").slice(0, 64))} client=${client}${reason ? ` reason=${reason}` : ""}`);
}

function readCookie(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return "";
}

function startSession(req, res, userId) {
  const token = newToken(); // S-SESS-1, S-SESS-5
  db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now());
  db.prepare("INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
    hashToken(token), // S-SESS-3
    userId,
    now() + SESSION_MAX_AGE
  );
  res.setHeader("Set-Cookie", sessionCookie(COOKIE, token, proxies.isHttps(info(req)), SESSION_MAX_AGE));
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, status, error) => res.status(status).json({ error });

/** Adds sign-in to an Express app. Call once, after app.use(express.json()) and before your own routes. */
function install(app) {
  // Who is signed in: req.user = { id, username, role } or null.
  app.use((req, res, next) => {
    req.user = null;
    const token = readCookie(req);
    if (token && token.length <= 128) {
      const h = hashToken(token);
      const row = db
        .prepare(
          `SELECT u.id, u.username, u.role FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
           WHERE s.token_hash = ? AND s.expires_at > ? AND u.password_hash != ''`
        )
        .get(h, now());
      if (row) req.user = { id: row.id, username: row.username, role: row.role, tokenHash: h };
    }
    next();
  });

  // S-CSRF-1, 2, 4, 6: every write. Browsers pass on Origin / Sec-Fetch-Site; scripts send JSON or X-AoN-Request: 1.
  app.use((req, res, next) => {
    if (SAFE.has(req.method) || proxies.checkWrite(info(req), corsOrigins)) return next();
    fail(res, 403, "Cross-origin request refused");
  });

  app.use("/api/auth", (req, res, next) => {
    ensureSetup();
    next();
  });

  app.get("/signin", (req, res) => {
    ensureSetup();
    res.type("html").send(SIGNIN_PAGE);
  });

  app.get("/api/auth/status", (req, res) => {
    res.json({
      setupRequired: unclaimed() > 0,
      setupLocal: clientOf(req).local,
      registration: registrationOn(),
      user: req.user ? { id: req.user.id, username: req.user.username, role: req.user.role } : null,
    });
  });

  app.post("/api/auth/setup", wrap(async (req, res) => {
    const { username, code, password, repeat } = req.body || {};
    if (unclaimed() === 0) return fail(res, 400, "This app is already set up. Sign in instead.");
    const { client, local } = clientOf(req);
    if (!local) {
      log("setup refused", username, client, "not local"); // S-SETUP-6
      return fail(res, 403, "Setup is only possible from your local network.");
    }
    if (typeof username !== "string" || typeof code !== "string" || !username || !code) {
      return fail(res, 400, "Username and setup code are required.");
    }
    const key = limitKey(client, username);
    if (limiter.blocked(key)) return fail(res, 429, "Too many failed tries. Try again in 15 minutes.");
    const user = db.prepare("SELECT id, username FROM auth_users WHERE username = ? AND password_hash = ''").get(username);
    if (!user) {
      limiter.fail(key);
      log("setup failed", username, client, "no such account waiting");
      return fail(res, 401, "Wrong username or setup code.");
    }
    let claimed;
    try {
      // S-SETUP-9: the code is used up only when the new password is saved.
      claimed = await setup.use(code, async () => {
        const bad = await policyError(password);
        if (bad) throw Object.assign(new Error(`Password: ${bad}.`), { status: 400 });
        if (password !== repeat) throw Object.assign(new Error("The two passwords do not match."), { status: 400 });
        const hash = await hashPassword(password);
        const r = db.prepare("UPDATE auth_users SET password_hash = ? WHERE id = ? AND password_hash = ''").run(hash, user.id);
        if (r.changes !== 1) throw Object.assign(new Error("This account was claimed already."), { status: 409 });
        db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(user.id);
      });
    } catch (err) {
      if (err instanceof SetupBusyError) return fail(res, 409, "Another setup is running. Try again in a moment.");
      if (err && err.status) return fail(res, err.status, err.message);
      throw err;
    }
    if (!claimed) {
      limiter.fail(key);
      log("setup failed", username, client, "wrong code");
      return fail(res, 401, "Wrong username or setup code.");
    }
    limiter.success(key);
    startSession(req, res, user.id);
    log("setup ok", user.username, client);
    res.json({ ok: true });
  }));

  app.post("/api/auth/login", wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
      return fail(res, 400, "Username and password are required.");
    }
    const { client } = clientOf(req);
    const key = limitKey(client, username);
    if (limiter.blocked(key)) return fail(res, 429, "Too many failed sign-ins. Try again in 15 minutes.");
    const user = db.prepare("SELECT * FROM auth_users WHERE username = ?").get(username);
    let result = { ok: false, needsRehash: false };
    if (user && user.password_hash) result = await verify(password, user.password_hash);
    else await verifyDummy(password); // S-PASS-5
    if (!result.ok) {
      limiter.fail(key);
      log("sign-in failed", username, client, user ? "wrong password" : "unknown user");
      return fail(res, 401, "Invalid username or password"); // S-RATE-3
    }
    if (result.needsRehash) {
      db.prepare("UPDATE auth_users SET password_hash = ? WHERE id = ? AND password_hash = ?").run(
        await hashPassword(password), user.id, user.password_hash); // S-PASS-3
    }
    limiter.success(key);
    startSession(req, res, user.id);
    log("sign-in ok", user.username, client);
    res.json({ id: user.id, username: user.username, role: user.role });
  }));

  app.post("/api/auth/logout", (req, res) => {
    if (req.user) db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(req.user.tokenHash);
    res.setHeader("Set-Cookie", sessionCookie(COOKIE, "", proxies.isHttps(info(req)), 0));
    res.json({ ok: true });
  });

  app.get("/api/auth/me", requireAuth, (req, res) => {
    res.json({ id: req.user.id, username: req.user.username, role: req.user.role });
  });

  app.post("/api/auth/password", requireAuth, wrap(async (req, res) => {
    const { current, password, repeat } = req.body || {};
    const user = db.prepare("SELECT * FROM auth_users WHERE id = ?").get(req.user.id);
    if (!user || !(await verify(String(current || ""), user.password_hash)).ok) return fail(res, 401, "Current password is wrong.");
    const bad = await policyError(password);
    if (bad) return fail(res, 400, `Password: ${bad}.`);
    if (password !== repeat) return fail(res, 400, "The two passwords do not match.");
    db.prepare("UPDATE auth_users SET password_hash = ? WHERE id = ?").run(await hashPassword(password), user.id);
    db.prepare("DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?").run(user.id, req.user.tokenHash); // S-SESS-4
    res.json({ ok: true });
  }));

  app.post("/api/auth/register", wrap(async (req, res) => {
    if (!registrationOn()) return fail(res, 403, "Registration is off. Ask the admin for an account.");
    const { username, password, repeat } = req.body || {};
    const made = await createUser(username, password, "user", repeat);
    if (made.error) return fail(res, made.status, made.error);
    startSession(req, res, made.id);
    res.status(201).json({ id: made.id, username: made.username, role: "user" });
  }));

  app.get("/api/auth/users", requireAdmin, (req, res) => {
    res.json(db.prepare("SELECT id, username, role, password_hash = '' AS waiting, created_at FROM auth_users ORDER BY id").all());
  });

  app.post("/api/auth/users", requireAdmin, wrap(async (req, res) => {
    const { username, password, role } = req.body || {};
    const made = await createUser(username, password, role === "admin" ? "admin" : "user");
    if (made.error) return fail(res, made.status, made.error);
    res.status(201).json({ id: made.id, username: made.username, role: made.role });
  }));

  app.delete("/api/auth/users/:id", requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const target = db.prepare("SELECT id, role FROM auth_users WHERE id = ?").get(id);
    if (!target) return fail(res, 404, "No such account.");
    const admins = db.prepare("SELECT COUNT(*) AS n FROM auth_users WHERE role = 'admin'").get().n;
    if (target.role === "admin" && admins <= 1) return fail(res, 400, "The last admin cannot be removed."); // S-ACCT-3
    db.prepare("DELETE FROM auth_users WHERE id = ?").run(id);
    res.json({ ok: true });
  });

  app.put("/api/auth/settings", requireAdmin, (req, res) => {
    const on = req.body && req.body.registration === true;
    db.prepare("INSERT INTO auth_settings (key, value) VALUES ('registration', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(on ? "on" : "off");
    res.json({ registration: on });
  });
}

/** Makes an account. Returns { id, username, role } or { error, status }. */
async function createUser(username, password, role = "user", repeat = password) {
  if (typeof username !== "string" || username.trim().length < 3 || username.length > 64) {
    return { error: "Use a username of 3 to 64 characters.", status: 400 };
  }
  const bad = await policyError(password);
  if (bad) return { error: `Password: ${bad}.`, status: 400 };
  if (password !== repeat) return { error: "The two passwords do not match.", status: 400 };
  const hash = await hashPassword(password);
  try {
    const r = db.prepare("INSERT INTO auth_users (username, password_hash, role) VALUES (?, ?, ?)").run(username.trim(), hash, role);
    return { id: Number(r.lastInsertRowid), username: username.trim(), role };
  } catch {
    return { error: "That username is taken.", status: 400 };
  }
}

/** Express middleware: 401 unless signed in. */
function requireAuth(req, res, next) {
  if (!req.user) return fail(res, 401, "Not signed in");
  next();
}

/** Express middleware: 403 unless signed in as an admin. */
function requireAdmin(req, res, next) {
  if (!req.user) return fail(res, 401, "Not signed in");
  if (req.user.role !== "admin") return fail(res, 403, "Admins only");
  next();
}

// At start: make and log a setup code if the first account still has no password.
ensureSetup();

const SIGNIN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title>
<style>
body{font-family:system-ui,sans-serif;background:#f4f4f5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#fff;padding:24px;border-radius:10px;box-shadow:0 1px 4px #0002;width:300px;display:flex;flex-direction:column;gap:10px}
input,button{font:inherit;padding:8px;border-radius:6px;border:1px solid #ccc}button{background:#6d28d9;color:#fff;border:0;cursor:pointer}
.err{color:#b91c1c;font-size:14px}.note{color:#555;font-size:13px}[hidden]{display:none}
</style></head><body>
<form id="f">
  <h2 id="title">Sign in</h2>
  <p class="note" id="note" hidden>Enter the setup code from the AppForge Hub log (Unraid: Docker &gt; AppForge-Hub &gt; Logs). It works once, only from your local network.</p>
  <input id="username" placeholder="Username" autocomplete="username" required>
  <input id="code" placeholder="Setup code" autocomplete="one-time-code" hidden>
  <input id="password" type="password" placeholder="Password" autocomplete="current-password" required>
  <input id="repeat" type="password" placeholder="Repeat password" autocomplete="new-password" hidden>
  <p class="err" id="err"></p>
  <button id="go">Sign in</button>
</form>
<script>
let setupMode = false;
const $ = (id) => document.getElementById(id);
fetch("api/auth/status").then((r) => r.json()).then((s) => {
  if (s.user) { location.href = "./"; return; }
  if (!s.setupRequired) return;
  setupMode = true;
  $("title").textContent = "Set your password";
  $("note").hidden = $("code").hidden = $("repeat").hidden = false;
  $("code").required = $("repeat").required = true;
  $("password").autocomplete = "new-password";
  $("go").textContent = "Save and sign in";
  if (!s.setupLocal) $("err").textContent = "Setup works only from your local network.";
});
$("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("err").textContent = "";
  const body = { username: $("username").value, password: $("password").value };
  if (setupMode) { body.code = $("code").value; body.repeat = $("repeat").value; }
  const r = await fetch(setupMode ? "api/auth/setup" : "api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (r.ok) { location.href = "./"; return; }
  $("err").textContent = (await r.json().catch(() => ({}))).error || "Failed";
});
</script></body></html>`;

module.exports = { install, requireAuth, requireAdmin, createUser };
