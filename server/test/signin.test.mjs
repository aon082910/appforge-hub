// AoN Sign-In Spec 2.0.1 rules as the hub applies them: first login, cloudflared not local, sessions,
// cross-site writes, rate limit, reset-password, and the upgrade from hub 0.1.x (bcrypt + JWT).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";
import { serverDir, startHub } from "./helpers.mjs";

const run = promisify(execFile);
const PORT = 21000 + Math.floor(Math.random() * 300);
const PASSWORD = "first-password-123";

test("new install: AUTH_USERNAME account, setup code only in the log, local only, rules of the claim", async (t) => {
  const hub = await startHub({ port: PORT, env: { AUTH_USERNAME: "joseph" } });
  t.after(() => hub.stop());
  const code = await hub.hubCode();
  const status = await hub.api("GET", "/api/auth/status");
  assert.deepEqual(status.json, { setupRequired: true, setupLocal: true, ssoEnabled: false });
  assert.doesNotMatch(status.text, new RegExp(code), "S-SETUP-3: the code is never in an answer");

  const body = { username: "joseph", code, password: PASSWORD, repeat: PASSWORD };
  // S-NET-4: cloudflared on the Unraid host connects from 127.0.0.1 and adds forwarding headers.
  for (const h of [{ "cf-connecting-ip": "203.0.113.9" }, { "x-forwarded-for": "192.168.1.50" }]) {
    const r = await hub.api("POST", "/api/auth/setup", { body, headers: h });
    assert.equal(r.status, 403, JSON.stringify(h));
    assert.equal((await hub.api("GET", "/api/auth/status", { headers: h })).json.setupLocal, false);
  }
  // Wrong code, wrong username, repeat mismatch.
  assert.equal((await hub.api("POST", "/api/auth/setup", { body: { ...body, code: "AAAA-AAAA-AAAA-AAAA" } })).status, 401);
  assert.equal((await hub.api("POST", "/api/auth/setup", { body: { ...body, username: "aon0829" } })).status, 401);
  assert.equal((await hub.api("POST", "/api/auth/setup", { body: { ...body, repeat: "other-password-123" } })).status, 400);

  // S-SETUP-4: lower case, spaces and O/I/L typos still match. Then the code is used up.
  const typed = code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l");
  const ok = await hub.api("POST", "/api/auth/setup", { body: { ...body, code: typed } });
  assert.equal(ok.status, 200, ok.text);
  // S-SESS-1: HttpOnly, SameSite=Lax, Path=/, no Secure over plain HTTP.
  assert.match(ok.setCookie, /^appforge_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/);
  assert.equal((await hub.api("POST", "/api/auth/setup", { body, auth: false })).status, 400);

  // S-PASS-1 and S-SESS-3: argon2id in the database, the session stored as SHA-256 only.
  const db = new DatabaseSync(path.join(hub.dataDir, "appforge.db"), { readOnly: true });
  const user = db.prepare("SELECT username, password_hash, role FROM users").all();
  assert.equal(user.length, 1);
  assert.equal(user[0].username, "joseph");
  assert.equal(user[0].role, "admin");
  assert.match(user[0].password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  const token = hub.cookie.split("=")[1];
  const sessions = db.prepare("SELECT token_hash FROM sessions").all().map((r) => r.token_hash);
  assert.deepEqual(sessions, [createHash("sha256").update(token).digest("hex")]);
  db.close();
  assert.doesNotMatch(hub.log, new RegExp(token), "S-LOG-1: no tokens in the log");
  assert.doesNotMatch(hub.log, new RegExp(PASSWORD), "S-LOG-1: no passwords in the log");
});

test("cross-site writes are refused, same-origin and script writes pass (S-CSRF-1, 2, 4, 6)", async (t) => {
  const hub = await startHub({ port: PORT + 1 });
  t.after(() => hub.stop());
  await hub.claim();
  const make = (headers, body = { name: "p" }, raw = false) =>
    hub.api("POST", "/api/projects", { body, headers, raw });
  assert.equal((await make({ origin: "http://evil.example" })).status, 403);
  assert.equal((await make({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await make({ "sec-fetch-site": "same-site" })).status, 403);
  // A form post from another site: no JSON, no Origin, no Sec-Fetch-Site.
  assert.equal((await make({ "content-type": "application/x-www-form-urlencoded" }, "name=p", true)).status, 403);
  // Same-origin browser write and a script sending JSON pass.
  assert.equal((await make({ origin: hub.base, "sec-fetch-site": "same-origin" })).status, 200);
  assert.equal((await make({})).status, 200);
  // Body-less writes from scripts need X-AoN-Request: 1 (the helper sends it; without it: 403).
  const projects = (await hub.api("GET", "/api/projects")).json;
  const r = await fetch(`${hub.base}/api/projects/${projects[0].id}/stop`, { method: "POST", headers: { cookie: hub.cookie } });
  assert.equal(r.status, 403);
  // Sign-in itself is a write: a cross-site sign-in form is refused.
  const login = await hub.api("POST", "/api/auth/login", {
    body: { username: "aon0829", password: "a-long-password-123" },
    headers: { "sec-fetch-site": "cross-site" },
    auth: false,
  });
  assert.equal(login.status, 403);
});

test("10 failed sign-ins in 15 minutes block that address and username (S-RATE-1, S-RATE-3)", async (t) => {
  const hub = await startHub({ port: PORT + 2 });
  t.after(() => hub.stop());
  await hub.claim();
  const unknown = await hub.api("POST", "/api/auth/login", { body: { username: "nobody", password: "x" }, auth: false });
  const wrong = await hub.api("POST", "/api/auth/login", { body: { username: "aon0829", password: "x" }, auth: false });
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.json, wrong.json, "S-RATE-3: the same answer for an unknown user");
  for (let i = 0; i < 9; i++) {
    await hub.api("POST", "/api/auth/login", { body: { username: "aon0829", password: "x" }, auth: false });
  }
  const right = await hub.api("POST", "/api/auth/login", { body: { username: "aon0829", password: "a-long-password-123" }, auth: false });
  assert.equal(right.status, 429);
  // Another username from the same address is a different key.
  assert.equal((await hub.api("POST", "/api/auth/login", { body: { username: "other", password: "x" }, auth: false })).status, 401);
});

test("reset-password clears the password and sessions; the running hub logs a new code (S-SETUP-7)", async (t) => {
  const hub = await startHub({ port: PORT + 3 });
  t.after(() => hub.stop());
  await hub.claim();
  assert.equal((await hub.api("GET", "/api/auth/me")).status, 200);
  const before = hub.log.length;
  const out = await run(process.execPath, [path.join(serverDir, "node_modules", "tsx", "dist", "cli.mjs"), "src/cli.ts", "reset-password"], {
    cwd: serverDir,
    env: { ...process.env, APPFORGE_DATA_DIR: hub.dataDir },
  });
  assert.match(out.stdout, /password of "aon0829" is cleared/);
  assert.doesNotMatch(out.stdout, /[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/, "the command prints no code");
  assert.equal((await hub.api("GET", "/api/auth/me")).status, 401, "the session ended");
  // The health check (GET /api/auth/status) makes the running server notice and log a new code.
  assert.equal((await hub.api("GET", "/api/auth/status")).json.setupRequired, true);
  const code = await hub.hubCode(before);
  const r = await hub.api("POST", "/api/auth/setup", { body: { username: "aon0829", code, password: "second-password-123", repeat: "second-password-123" } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await hub.api("POST", "/api/auth/login", { body: { username: "aon0829", password: "a-long-password-123" }, auth: false })).status, 401);
});

test("upgrade from hub 0.1.x: the old account and bcrypt password still work and move to argon2id", async (t) => {
  // A 0.1.2-shaped database: users without a role column, a bcrypt hash, a project and a chat message.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-old-"));
  const old = new DatabaseSync(path.join(dataDir, "appforge.db"));
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
      port INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  old.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("joe", bcrypt.hashSync("old-password", 10));
  old.prepare("INSERT INTO settings (key, value) VALUES ('ai_provider', 'anthropic')").run();
  old.prepare("INSERT INTO projects (id, name) VALUES ('oldproj123', 'Old app')").run();
  old.prepare("INSERT INTO chat_messages (project_id, role, content) VALUES ('oldproj123', 'user', 'hi')").run();
  old.close();
  fs.writeFileSync(path.join(dataDir, "session-secret"), "x".repeat(64));

  const hub = await startHub({ port: PORT + 4, dataDir });
  t.after(() => hub.stop());
  assert.equal((await hub.api("GET", "/api/auth/status")).json.setupRequired, false, "no new account, no setup");
  assert.doesNotMatch(hub.log, /first login setup code/);
  // The old 8-character password still signs in (S-PASS-2), then it is re-hashed (S-PASS-3).
  const r = await hub.api("POST", "/api/auth/login", { body: { username: "joe", password: "old-password" } });
  assert.equal(r.status, 200, r.text);
  const db = new DatabaseSync(path.join(dataDir, "appforge.db"), { readOnly: true });
  const users = db.prepare("SELECT username, password_hash, role FROM users").all();
  assert.equal(users.length, 1);
  assert.equal(users[0].role, "admin");
  assert.match(users[0].password_hash, /^\$argon2id\$/);
  db.close();
  assert.equal((await hub.api("GET", "/api/projects")).json[0].name, "Old app");
  assert.equal((await hub.api("GET", "/api/settings")).json.provider, "anthropic");
  // Signs in again with the same password after the re-hash.
  assert.equal((await hub.api("POST", "/api/auth/login", { body: { username: "joe", password: "old-password" }, auth: false })).status, 200);
});

test("behind a trusted proxy that rewrites Host, X-Forwarded-Host matches the Origin (S-CSRF-1, S-CSRF-5)", async (t) => {
  const hub = await startHub({ port: PORT + 5, env: { TRUSTED_PROXIES: "127.0.0.1, ::1" } });
  t.after(() => hub.stop());
  await hub.claim();
  const via = { origin: "https://forge.example", "x-forwarded-host": "forge.example", "x-forwarded-for": "192.168.1.20" };
  assert.equal((await hub.api("POST", "/api/projects", { body: { name: "p" }, headers: via })).status, 200);
  assert.equal((await hub.api("GET", "/api/projects", { headers: via })).status, 200);
  // Without the header, the same Origin is foreign.
  assert.equal((await hub.api("GET", "/api/projects", { headers: { origin: "https://forge.example" } })).status, 403);
  // The trusted proxy forwards the client address: a LAN client is local, an internet one is not.
  assert.equal((await hub.api("GET", "/api/auth/status", { headers: { "x-forwarded-for": "192.168.1.20" } })).json.setupLocal, true);
  assert.equal((await hub.api("GET", "/api/auth/status", { headers: { "x-forwarded-for": "203.0.113.9" } })).json.setupLocal, false);
});
