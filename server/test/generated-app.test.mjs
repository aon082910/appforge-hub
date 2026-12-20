// A freshly generated app (the runtime template, as the hub scaffolds it) enforces the AoN Sign-In login,
// through the hub's /preview/ proxy, under the same sandbox the hub uses. An app made before hub 0.2.0
// (its own bcrypt + JWT lib/auth.js) still starts.
// Needs the runtime template's packages: cd server/runtime-template && npm ci
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverDir, startHub } from "./helpers.mjs";

const PORT = 21400 + Math.floor(Math.random() * 300);
const PASSWORD = "app-password-1234";
let hub;

test.before(async () => {
  assert.ok(
    fs.existsSync(path.join(serverDir, "runtime-template", "node_modules", "express")),
    "run `npm ci` in server/runtime-template first"
  );
  hub = await startHub({ port: PORT, env: { OPENAI_API_KEY: "sk-test-should-not-leak" } });
  await hub.claim();
});
test.after(() => hub.stop());

/** The app passed its crash window; wait until it answers through the preview (loading takes longer under --permission). */
async function waitReady(id, sub = "") {
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${hub.base}/preview/${id}/${sub}`, { headers: { cookie: hub.cookie } });
    if (r.status !== 502) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("app did not answer:\n" + (await hub.api("GET", `/api/projects/${id}/logs`)).json.log);
}

async function newRunningApp(name) {
  const id = (await hub.api("POST", "/api/projects", { body: { name } })).json.id;
  const run = await hub.api("POST", `/api/projects/${id}/run`);
  assert.equal(run.status, 200, run.text);
  assert.equal(run.json.crashed, false, run.text);
  await waitReady(id, "api/health");
  return id;
}

/** Calls the app through the hub preview, with the hub session and the app's own cookie jar. */
function appClient(id) {
  let appCookie = "";
  return {
    get cookie() {
      return appCookie;
    },
    async call(method, sub, { body, headers = {} } = {}) {
      const cookies = [hub.cookie, appCookie].filter(Boolean).join("; ");
      const r = await fetch(`${hub.base}/preview/${id}/${sub}`, {
        method,
        headers: { cookie: cookies, ...(body ? { "content-type": "application/json" } : { "x-aon-request": "1" }), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "manual",
      });
      const text = await r.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        /* html */
      }
      const sc = r.headers.get("set-cookie");
      if (sc) appCookie = sc.split(";")[0];
      return { status: r.status, json, text, setCookie: sc };
    },
  };
}

test("a fresh app enforces the new login: setup code in the hub log only, local only, sessions, argon2id", async () => {
  const id = await newRunningApp("Fresh app");
  const dir = path.join(hub.dataDir, "projects", id);
  for (const f of ["lib/auth.js", "lib/aon-signin/setup.js", "lib/aon-signin/index.js", "lib/aon-signin/package.json"]) {
    assert.ok(fs.existsSync(path.join(dir, f)), `scaffolded ${f}`);
  }
  const app = appClient(id);

  assert.equal((await app.call("GET", "api/health")).status, 200);
  assert.equal((await app.call("GET", "api/whoami")).status, 401, "protected route before sign-in");
  const page = await app.call("GET", "signin");
  assert.equal(page.status, 200);
  assert.match(page.text, /Sign in/);
  const status = await app.call("GET", "api/auth/status");
  assert.deepEqual(status.json, { setupRequired: true, setupLocal: true, registration: false, user: null });

  // The app's code went to the hub's own log (docker logs), not to the app log the hub shows on a page.
  const code = await hub.appCode(id);
  const appLog = (await hub.api("GET", `/api/projects/${id}/logs`)).json.log;
  assert.doesNotMatch(appLog, new RegExp(code));
  assert.doesNotMatch(page.text + status.text, new RegExp(code));

  const body = { username: "aon0829", code, password: PASSWORD, repeat: PASSWORD };
  // Internet traffic through cloudflared (forwarding headers on a 127.0.0.1 connection) is not local.
  const far = await app.call("POST", "api/auth/setup", { body, headers: { "cf-connecting-ip": "203.0.113.9" } });
  assert.equal(far.status, 403, far.text);
  assert.equal((await app.call("GET", "api/auth/status", { headers: { "x-forwarded-for": "198.51.100.7" } })).json.setupLocal, false);
  // No default password: nothing signs in before the claim.
  assert.equal((await app.call("POST", "api/auth/login", { body: { username: "aon0829", password: PASSWORD } })).status, 401);
  // Too short: refused, the code stays valid (S-SETUP-9).
  assert.equal((await app.call("POST", "api/auth/setup", { body: { ...body, password: "short", repeat: "short" } })).status, 400);

  const claimed = await app.call("POST", "api/auth/setup", { body });
  assert.equal(claimed.status, 200, claimed.text);
  assert.match(claimed.setCookie, new RegExp(`^afapp_${id}=[A-Za-z0-9_-]{43}; Max-Age=2592000; HttpOnly; SameSite=Lax; Path=/preview/${id}/$`));
  assert.deepEqual((await app.call("GET", "api/whoami")).json, { username: "aon0829" });
  assert.equal((await app.call("POST", "api/auth/setup", { body })).status, 400, "claimed only once");

  // Cross-site writes to the app are refused.
  assert.equal((await app.call("POST", "api/auth/logout", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);

  // argon2id hash and SHA-256 session in the app's own database; the hub's AI key never reached the app.
  const db = new DatabaseSync(path.join(dir, "data.sqlite"), { readOnly: true });
  assert.match(db.prepare("SELECT password_hash FROM auth_users WHERE username = 'aon0829'").get().password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.match(db.prepare("SELECT token_hash FROM auth_sessions").get().token_hash, /^[0-9a-f]{64}$/);
  db.close();

  // Sign out, sign in with the password, an admin makes a second user.
  assert.equal((await app.call("POST", "api/auth/logout")).status, 200);
  assert.equal((await app.call("GET", "api/whoami")).status, 401);
  assert.equal((await app.call("POST", "api/auth/login", { body: { username: "aon0829", password: "wrong-password-1" } })).status, 401);
  assert.equal((await app.call("POST", "api/auth/login", { body: { username: "aon0829", password: PASSWORD } })).status, 200);
  assert.equal((await app.call("POST", "api/auth/register", { body: { username: "kid", password: PASSWORD, repeat: PASSWORD } })).status, 403, "registration is off by default");
  assert.equal((await app.call("POST", "api/auth/users", { body: { username: "kid", password: PASSWORD } })).status, 201);
});

test("the app's cookie stays its own: other cookies never reach it, and it cannot set others", async () => {
  const id = await newRunningApp("Cookie app");
  const dir = path.join(hub.dataDir, "projects", id);
  const server = `
const http = require("http");
http.createServer((req, res) => {
  res.setHeader("set-cookie", ["stolen=1; Path=/", "afapp_${id}=ok; Path=/; Domain=evil.example"]);
  res.end(JSON.stringify({ cookie: req.headers.cookie || "", host: req.headers.host, xff: req.headers["x-forwarded-for"] || "" }));
}).listen(process.env.PORT);`;
  assert.equal((await hub.api("PUT", `/api/projects/${id}/file`, { body: { path: "server.js", content: server } })).status, 200);
  await waitReady(id);
  const r = await fetch(`${hub.base}/preview/${id}/`, { headers: { cookie: `${hub.cookie}; afapp_${id}=mine; afapp_other=no; x=1` } });
  const seen = await r.json();
  assert.equal(seen.cookie, `afapp_${id}=mine`);
  assert.equal(seen.host, new URL(hub.base).host, "the app sees the hub's Host (S-CSRF-1)");
  assert.equal(seen.xff, "");
  assert.equal(r.headers.get("set-cookie"), `afapp_${id}=ok; Path=/preview/${id}/`);
  const far = await (await fetch(`${hub.base}/preview/${id}/`, { headers: { cookie: hub.cookie, "cf-connecting-ip": "203.0.113.9" } })).json();
  assert.equal(far.xff, "127.0.0.1", "not local to the hub: the app gets a forwarding header");
  assert.ok(fs.existsSync(dir));
});

test("an app made before hub 0.2.0 (bcrypt + JWT lib/auth.js) still starts and keeps the old prompt", async () => {
  const id = (await hub.api("POST", "/api/projects", { body: { name: "Old app" } })).json.id;
  const dir = path.join(hub.dataDir, "projects", id);
  // The 0.1.2 template files (test/fixtures/v1-app), as an old project has them.
  const git = (p) => fs.readFileSync(path.join(serverDir, "test", "fixtures", "v1-app", p), "utf8");
  fs.rmSync(path.join(dir, "lib", "aon-signin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "lib", "auth.js"), git("lib/auth.js"));
  const server = git("server.js").replace(
    'app.get("/api/health"',
    `const { registerUser, verifyUser, signToken } = require("./lib/auth");
app.get("/api/check", (req, res) => { const u = registerUser("a@b.c", "pw"); res.json({ ok: !!verifyUser("a@b.c", "pw"), t: !!signToken(u) }); });
app.get("/api/health"`
  );
  fs.writeFileSync(path.join(dir, "server.js"), server);
  const run = await hub.api("POST", `/api/projects/${id}/run`);
  assert.equal(run.json.crashed, false, run.text);
  await waitReady(id, "api/health");
  const r = await fetch(`${hub.base}/preview/${id}/api/check`, { headers: { cookie: hub.cookie } });
  assert.deepEqual(await r.json(), { ok: true, t: true });
  assert.equal(fs.existsSync(path.join(dir, "lib", "aon-signin")), false, "an old app gets no module copy");
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "lib", "auth.js"), "utf8"), /appforge-auth:\s*2/, "chats keep the old prompt");
});
