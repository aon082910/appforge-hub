// AoN Sign-In 2.1.0 in the hub: what the release before it stored still works after the update. The second
// step's sealed secret, the backup codes and the single sign-on key of the admin are written here the way hub
// 0.3.0 wrote them (its own sealing code, copied below, and a key file made earlier), then a hub that runs the
// 2.1.0 module starts on that data folder. Also the address cap of the limiter (S-RATE-4) seen through a trusted
// proxy, for the hub and for a generated app behind the hub's preview.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startHub, serverDir } from "./helpers.mjs";
import { totpCode, newTOTPSecret } from "../lib/aon-signin/index.js";

const PASSWORD = "a-long-password-123";

// ---- Hub 0.3.0's sealing, copied from its auth/secondStep.ts --------------------------------------------------
function legacySeal(key, userId, secret) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(`user:${userId}`, "utf8"));
  const body = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString("base64");
}
// 0.3.0 stored backup codes as SHA-256 (hex) of the code in upper case without dashes, as a JSON list.
const legacyBackupHash = (code) => crypto.createHash("sha256").update(code.replace(/-/g, "").toUpperCase()).digest("hex");

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
async function startFakeProvider() {
  const codes = new Map();
  const fake = {};
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, fake.base);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, { issuer: fake.base, authorization_endpoint: `${fake.base}/authorize`, token_endpoint: `${fake.base}/token` });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const entry = codes.get(form.get("code"));
        codes.delete(form.get("code"));
        if (!entry) return json(400, { error: "invalid_grant" });
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: fake.base, aud: "appforge-hub", iat: now, exp: now + 300, nonce: entry.nonce, sub: entry.sub, preferred_username: entry.name };
        json(200, { access_token: "at", token_type: "Bearer", id_token: `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.c2ln` });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fake.base = `http://127.0.0.1:${server.address().port}`;
  fake.issue = (authUrl, { sub, name }) => {
    const q = new URL(authUrl).searchParams;
    const code = crypto.randomBytes(12).toString("hex");
    codes.set(code, { nonce: q.get("nonce"), sub, name });
    return { code, state: q.get("state") };
  };
  fake.close = () => server.close();
  return fake;
}

/** A second browser on the same hub: its own cookies. */
const browser = (hub) => Object.assign(Object.create(Object.getPrototypeOf(hub)), hub, { cookie: "", jar: new Map() });
// A write like a plain-HTTP LAN browser makes it: a real Origin and no Sec-Fetch-Site.
const post = (b, url, body) => b.api("POST", url, { body, headers: { origin: b.base } });

test("data written by hub 0.3.0 (sealed secret, backup codes, SSO key, key file) works under 2.1.0", async (t) => {
  const fake = await startFakeProvider();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-upgrade-"));
  const key = crypto.randomBytes(32);
  const keyFile = path.join(dataDir, "totp.key");
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  const env = { OIDC_ISSUER: fake.base, OIDC_CLIENT_ID: "appforge-hub", OIDC_REDIRECT_URL: "http://appforge.test/api/auth/oidc/callback" };
  let hub = await startHub({ port: 22000 + Math.floor(Math.random() * 100), dataDir, env });
  t.after(async () => {
    await hub.stop();
    fake.close();
  });
  await hub.claim(PASSWORD);
  await hub.stop();

  // The state 0.3.0 leaves: the admin has the second step on and an SSO key bound by hand.
  const secret = newTOTPSecret();
  const backup = ["ABCD-EFGH-JKMN-PQRS", "TVWX-YZ23-4567-8901", "ZZZZ-2222-3333-4444"];
  const db = new DatabaseSync(path.join(dataDir, "appforge.db"));
  const admin = db.prepare("SELECT id FROM users WHERE username = 'aon0829'").get();
  db.prepare("UPDATE users SET totp_secret = ?, totp_last_step = 0, backup_codes = ?, oidc_key = ? WHERE id = ?").run(
    legacySeal(key, admin.id, secret),
    JSON.stringify(backup.map(legacyBackupHash)),
    `${fake.base}|sub-joseph`,
    admin.id
  );
  db.close();

  hub = await startHub({ port: 22100 + Math.floor(Math.random() * 100), dataDir, env });
  assert.deepEqual(fs.readFileSync(keyFile), key, "the key file is the one 0.3.0 made, untouched");
  assert.doesNotMatch(hub.log, /made the key file/);

  const step = async () => {
    const b = browser(hub);
    const p = await post(b, "/api/auth/login", { username: "aon0829", password: PASSWORD });
    assert.deepEqual(p.json, { secondStep: true });
    return b;
  };
  const now = Math.floor(Date.now() / 1000);
  const b1 = await step();
  const viaCode = await post(b1, "/api/auth/login/code", { code: totpCode(secret, now) });
  assert.equal(viaCode.status, 200, viaCode.text);
  const me = await b1.api("GET", "/api/auth/me");
  assert.equal(me.json.security.totp, true);
  assert.equal(me.json.security.backupCodesLeft, 3);
  assert.equal((await post(await step(), "/api/auth/login/code", { code: totpCode(secret, now) })).status, 401, "the step 0.3.0 had seen is not accepted twice");

  const b2 = await step();
  const viaBackup = await post(b2, "/api/auth/login/code", { code: backup[1].toLowerCase().replace(/-/g, " ") });
  assert.equal(viaBackup.status, 200, viaBackup.text);
  assert.equal((await b2.api("GET", "/api/auth/me")).json.security.backupCodesLeft, 2);
  assert.equal((await post(await step(), "/api/auth/login/code", { code: backup[1] })).status, 401, "a used backup code is gone");

  // Single sign-on: the hand-bound admin still gets the hub's own second step, and the binding cookie keeps its name.
  const sso = browser(hub);
  const start = await sso.api("GET", "/api/auth/oidc/start");
  assert.equal(start.status, 302, start.text);
  assert.ok(sso.jar.has("appforge_oidc"));
  const { code, state } = fake.issue(start.location, { sub: "sub-joseph", name: "aon0829" });
  const cb = await sso.api("GET", `/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`);
  assert.match(cb.location, /second_step=1/);
  const done = await post(sso, "/api/auth/login/code", { code: backup[2] });
  assert.equal(done.status, 200, done.text);
  assert.equal((await sso.api("GET", "/api/auth/me")).json.security.sessionKind, "sso");
});

test("a key file that is lost: the sealed secret does not open, a backup code still signs in, the log says so (S-2FA-9)", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-lostkey-"));
  const key = crypto.randomBytes(32);
  const keyFile = path.join(dataDir, "totp.key");
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  let hub = await startHub({ port: 22200 + Math.floor(Math.random() * 100), dataDir });
  t.after(() => hub.stop());
  await hub.claim(PASSWORD);
  await hub.stop();
  const secret = newTOTPSecret();
  const db = new DatabaseSync(path.join(dataDir, "appforge.db"));
  const admin = db.prepare("SELECT id FROM users WHERE username = 'aon0829'").get();
  db.prepare("UPDATE users SET totp_secret = ?, backup_codes = ? WHERE id = ?").run(
    legacySeal(key, admin.id, secret),
    JSON.stringify([legacyBackupHash("ABCD-EFGH-JKMN-PQRS")]),
    admin.id
  );
  db.close();
  fs.rmSync(keyFile);
  hub = await startHub({ port: 22300 + Math.floor(Math.random() * 100), dataDir });
  assert.match(hub.log, /made the key file/);
  assert.match(hub.log, /old key file is missing/);
  const b = browser(hub);
  const p = await post(b, "/api/auth/login", { username: "aon0829", password: PASSWORD });
  assert.deepEqual(p.json, { secondStep: true }, 'a secret that does not open is never "second step off"');
  assert.equal((await post(b, "/api/auth/login/code", { code: totpCode(secret, Math.floor(Date.now() / 1000)) })).status, 401);
  assert.equal((await post(b, "/api/auth/login/code", { code: "ABCD-EFGH-JKMN-PQRS" })).status, 200);
});

test("address cap behind a trusted proxy: 50 failures from one client block it for every name, not another client (S-RATE-4)", async (t) => {
  const hub = await startHub({ port: 22400 + Math.floor(Math.random() * 100), env: { TRUSTED_PROXIES: "127.0.0.1" } });
  t.after(() => hub.stop());
  await hub.claim(PASSWORD);
  const attempt = (name, client) =>
    browser(hub).api("POST", "/api/auth/login", {
      body: { username: name, password: "not-the-password-0" },
      headers: { origin: hub.base, "x-forwarded-for": client },
    });
  for (let i = 0; i < 50; i++) {
    const r = await attempt(`spray${i % 5}`, "203.0.113.7"); // five names, ten tries each: no per-name limit blocks first
    assert.equal(r.status, 401, `try ${i}: ${r.text}`);
  }
  assert.equal((await attempt("never-tried-before", "203.0.113.7")).status, 429);
  assert.equal((await attempt("never-tried-before", "203.0.113.8")).status, 401, "another client address is not blocked");
});

// KNOWN LIMIT, recorded here on purpose (see the pull request): a generated app sees every request from the hub
// at 127.0.0.1 and trusts no proxy, so every client that is not local to the hub has the address 127.0.0.1 in
// the app's limiter. With the 2.1.0 cap, 50 failed app sign-ins by anyone block that app's sign-in for everyone
// for 15 minutes. If the hub passes the real address on later, this test is the one to change.
test("a generated app behind the hub: the address cap counts all remote clients together (known limit)", async (t) => {
  assert.ok(fs.existsSync(path.join(serverDir, "runtime-template", "node_modules", "express")), "run `npm ci` in server/runtime-template first");
  const hub = await startHub({ port: 22500 + Math.floor(Math.random() * 100), env: { TRUSTED_PROXIES: "127.0.0.1" } });
  t.after(() => hub.stop());
  await hub.claim(PASSWORD);
  const id = (await hub.api("POST", "/api/projects", { body: { name: "Cap app" } })).json.id;
  const run = await hub.api("POST", `/api/projects/${id}/run`);
  assert.equal(run.status, 200, run.text);
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${hub.base}/preview/${id}/api/health`, { headers: { cookie: hub.cookie } });
    if (r.status !== 502) break;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  const call = (name, client) =>
    fetch(`${hub.base}/preview/${id}/api/auth/login`, {
      method: "POST",
      headers: { cookie: hub.cookie, "content-type": "application/json", origin: hub.base, "x-forwarded-for": client },
      body: JSON.stringify({ username: name, password: "not-the-password-0" }),
    }).then((r) => r.status);
  for (let i = 0; i < 50; i++) assert.equal(await call(`spray${i % 5}`, "203.0.113.7"), 401, `try ${i}`);
  assert.equal(await call("never-tried-before", "203.0.113.8"), 429, "another remote client is blocked too");
});
