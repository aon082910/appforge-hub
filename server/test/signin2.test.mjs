// AoN Sign-In 2.0.1 in the hub: the second step with an authenticator app (S-2FA-*), the admin's single sign-on
// bound by hand with a fake OpenID Connect provider (S-OIDC-*), OIDC_PROVIDER_2FA, reset-password, the bounded
// verify for generated apps (S-PASS-7), Referrer-Policy and a write posted like a plain-HTTP LAN browser: Origin
// and no Sec-Fetch-Site (S-CSRF-6).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startHub, serverDir } from "./helpers.mjs";
import { totpCode } from "../lib/aon-signin/index.js";

const PASSWORD = "a-long-password-123";

// A code for a step the hub has not seen yet (S-2FA-1: it accepts the current step and one before or after, and
// never a step at or below the last one it accepted). Uses the current or the next step; when both are used, waits
// for the next 30-second step.
const lastStep = new Map();
async function nextCode(secret) {
  for (;;) {
    const cur = Math.floor(Date.now() / 1000 / 30);
    const step = Math.max(cur, (lastStep.get(secret) ?? 0) + 1);
    if (step <= cur + 1) {
      lastStep.set(secret, step);
      return totpCode(secret, step * 30);
    }
    await new Promise((r) => setTimeout(r, (cur + 1) * 30_000 - Date.now() + 200));
  }
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** A small OpenID Connect provider on loopback http (allowed, S-OIDC-5) with discovery and a token endpoint. */
async function startFakeProvider({ clientId = "appforge-hub" } = {}) {
  const codes = new Map();
  const fake = { tokenForms: [] };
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
        fake.tokenForms.push(Object.fromEntries(form));
        const entry = codes.get(form.get("code"));
        codes.delete(form.get("code"));
        if (!entry) return json(400, { error: "invalid_grant" });
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: fake.base, aud: clientId, iat: now, exp: now + 300, nonce: entry.nonce, sub: entry.sub, preferred_username: entry.name };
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

const oidcEnv = (fake, extra = {}) => ({
  OIDC_ISSUER: fake.base,
  OIDC_CLIENT_ID: "appforge-hub",
  OIDC_CLIENT_SECRET: "test-only-secret",
  OIDC_REDIRECT_URL: "http://appforge.test/api/auth/oidc/callback",
  ...extra,
});

/** A second browser on the same hub: its own cookies. */
function browser(hub) {
  return Object.assign(Object.create(Object.getPrototypeOf(hub)), hub, { cookie: "", jar: new Map() });
}

async function enrol(hub) {
  const begin = await hub.api("POST", "/api/auth/2fa/begin");
  assert.equal(begin.status, 200, begin.text);
  assert.match(begin.json.uri, /^otpauth:\/\/totp\/AppForge%20Hub:aon0829\?/);
  assert.match(begin.json.qr ?? "", /<svg/);
  assert.equal((await hub.api("POST", "/api/auth/2fa/enable", { body: { code: "000000" } })).status, 400);
  const on = await hub.api("POST", "/api/auth/2fa/enable", { body: { code: await nextCode(begin.json.secret) } });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.backupCodes.length, 10);
  return { secret: begin.json.secret, backup: on.json.backupCodes };
}

async function ssoRound(b, fake, who, start = "/api/auth/oidc/start") {
  const s = await b.api("GET", start);
  assert.equal(s.status, 302, s.text);
  const { code, state } = fake.issue(s.location, who);
  return b.api("GET", `/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`);
}

test("second step, hand-bound single sign-on, reset-password, Referrer-Policy (AoN Sign-In 2.0.1)", async (t) => {
  const fake = await startFakeProvider();
  const hub = await startHub({ port: 18740, env: oidcEnv(fake) });
  t.after(async () => {
    await hub.stop();
    fake.close();
  });
  await hub.claim(PASSWORD);
  const row = () => {
    const db = new DatabaseSync(path.join(hub.dataDir, "appforge.db"), { readOnly: true });
    try {
      return db.prepare("SELECT * FROM users WHERE username = 'aon0829'").get();
    } finally {
      db.close();
    }
  };
  let secret, backup;

  await t.test("turning the second step on, and signing in with a code (S-2FA-1, 2, 4, 5)", async () => {
    ({ secret, backup } = await enrol(hub));
    assert.ok(row().totp_secret && !row().totp_secret.includes(secret), "the secret is stored sealed");
    assert.match(hub.log, /made the key file for authenticator secrets/);
    const b = browser(hub);
    const p = await b.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } });
    assert.deepEqual(p.json, { secondStep: true });
    assert.equal(b.cookie, "", "no session yet");
    assert.match(p.headers.getSetCookie().join("\n"), /appforge_2fa=[^;]+;.*HttpOnly/i);
    assert.equal((await b.api("GET", "/api/projects")).status, 401);
    assert.equal((await b.api("POST", "/api/auth/login/code", { body: { code: "000000" } })).status, 401);
    const used = await nextCode(secret);
    assert.equal((await b.api("POST", "/api/auth/login/code", { body: { code: used } })).status, 200);
    assert.equal((await b.api("GET", "/api/projects")).status, 200);
    const me = await b.api("GET", "/api/auth/me");
    assert.equal(me.json.security.totp, true);
    assert.equal(me.json.security.backupCodesLeft, 10);

    const c = browser(hub);
    await c.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } });
    assert.equal((await c.api("POST", "/api/auth/login/code", { body: { code: used } })).status, 401, "no replay");
    assert.equal((await c.api("POST", "/api/auth/login/code", { body: { code: backup[9] } })).status, 200, "a backup code works");
    const d = browser(hub);
    await d.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } });
    assert.equal((await d.api("POST", "/api/auth/login/code", { body: { code: backup[9] } })).status, 401, "once");
    assert.match(hub.log, /backup code used user="aon0829"/);
    assert.doesNotMatch(hub.log, new RegExp(backup[9]));
  });

  await t.test("5 wrong codes end the step; the right password counts until a right code (S-2FA-5)", async () => {
    const b = browser(hub);
    await b.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } }); // 1 (2 from the step above)
    let last;
    for (let i = 0; i < 5; i++) last = await b.api("POST", "/api/auth/login/code", { body: { code: "000000" } }); // up to 7
    assert.equal(last.json.stepEnded, true);
    const r = await b.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } }); // 8
    assert.deepEqual(r.json, { secondStep: true });
    // A right code clears the counter.
    assert.equal((await b.api("POST", "/api/auth/login/code", { body: { code: backup[8] } })).status, 200);
  });

  await t.test("8 pending steps race with one code: exactly one session (S-2FA-1)", async () => {
    const browsers = Array.from({ length: 8 }, () => browser(hub));
    for (const b of browsers) await b.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } });
    const code = await nextCode(secret);
    const answers = await Promise.all(browsers.map((b) => b.api("POST", "/api/auth/login/code", { body: { code } })));
    assert.equal(answers.filter((a) => a.status === 200).length, 1, answers.map((a) => a.status).join(","));
    // Clear the counter for the tests below.
    const ok = browser(hub);
    await ok.api("POST", "/api/auth/login", { body: { username: "aon0829", password: PASSWORD } });
    assert.equal((await ok.api("POST", "/api/auth/login/code", { body: { code: backup[7] } })).status, 200);
  });

  await t.test("single sign-on reaches only a hand-bound account (S-OIDC-7, S-OIDC-8)", async () => {
    assert.equal((await hub.api("GET", "/api/auth/status")).json.ssoEnabled, true);
    const unbound = await ssoRound(browser(hub), fake, { sub: "s-joseph", name: "aon0829" });
    assert.match(unbound.location, /^\/\?sso_error=/, "never matched by name");
    assert.equal(row().oidc_key, null);

    assert.equal((await hub.api("POST", "/api/auth/oidc/link", { body: { password: PASSWORD, code: backup[6] } })).status, 401, "a backup code is not enough");
    const link = await hub.api("POST", "/api/auth/oidc/link", { body: { password: PASSWORD, code: await nextCode(secret) } });
    assert.equal(link.status, 200, link.text);
    const other = browser(hub);
    other.jar = new Map(hub.jar);
    const { code, state } = fake.issue(link.json.url, { sub: "s-joseph", name: "aon0829" });
    const elsewhere = await other.api("GET", `/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`);
    assert.match(elsewhere.location, /^\/settings\?sso_link=Single%20sign-on%20was%20not%20linked/, "only in the session that started it");
    assert.equal(row().oidc_key, null);
  });

  await t.test("the bound admin signs in by SSO and still gives the code; reset-password removes both (S-OIDC-8, S-SETUP-7)", async () => {
    const p = hub; // the password session from the claim
    const link = await p.api("POST", "/api/auth/oidc/link", { body: { password: PASSWORD, code: await nextCode(secret) } });
    assert.equal(link.status, 200, link.text);
    const r = fake.issue(link.json.url, { sub: "s-joseph", name: "aon0829" });
    const bound = await p.api("GET", `/api/auth/oidc/callback?code=${r.code}&state=${encodeURIComponent(r.state)}`);
    assert.equal(bound.location, `/settings?sso_link=${encodeURIComponent("Single sign-on is linked to this account.")}`);
    assert.equal(row().oidc_key, `${fake.base}|s-joseph`);
    assert.equal(fake.tokenForms.at(-1).client_secret, "test-only-secret");
    assert.doesNotMatch(hub.log, /test-only-secret/);
    assert.equal((await p.api("POST", "/api/auth/2fa/disable", { body: { password: PASSWORD, code: backup[4] } })).status, 409, "unlink first");

    const s = browser(hub);
    const sso = await ssoRound(s, fake, { sub: "s-joseph", name: "aon0829" });
    assert.equal(sso.location, "/?second_step=1");
    assert.equal(s.cookie, "");
    assert.equal((await s.api("POST", "/api/auth/login/code", { body: { code: backup[3] } })).status, 200);
    assert.equal((await s.api("GET", "/api/auth/me")).json.security.sessionKind, "sso");
    assert.equal((await s.api("POST", "/api/auth/oidc/unlink", { body: { password: PASSWORD, code: backup[2] } })).status, 403, "needs a password session");

    const out = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "reset-password"], {
      cwd: serverDir,
      env: { ...process.env, APPFORGE_DATA_DIR: hub.dataDir },
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    const after = row();
    assert.equal(after.password_hash, "");
    assert.equal(after.totp_secret, null);
    assert.equal(after.backup_codes, null);
    assert.equal(after.oidc_key, null);
  });

  await t.test("Referrer-Policy and a write from a plain-HTTP LAN browser (S-CSRF-6)", async () => {
    const page = await fetch(hub.base + "/");
    assert.equal(page.headers.get("referrer-policy"), "same-origin");
    const api = await fetch(hub.base + "/api/auth/status");
    assert.equal(api.headers.get("referrer-policy"), "same-origin");
    // Origin and no Sec-Fetch-Site: what a browser on http://<LAN address> sends.
    const lan = await fetch(hub.base + "/api/auth/logout", { method: "POST", headers: { origin: hub.base } });
    assert.equal(lan.status, 200);
    const evil = await fetch(hub.base + "/api/auth/logout", { method: "POST", headers: { origin: "http://evil.example" } });
    assert.equal(evil.status, 403);
    const nul = await fetch(hub.base + "/api/auth/logout", { method: "POST", headers: { origin: "null" } });
    assert.equal(nul.status, 403);
    // The provider sends the browser back with a cross-site top-level GET: the /api checks must let it through
    // (it fails here on the state, not with 403).
    const back = await fetch(hub.base + "/api/auth/oidc/callback?code=x&state=y", {
      redirect: "manual",
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", referer: `${fake.base}/authorize` },
    });
    assert.equal(back.status, 302);
    assert.match(back.headers.get("location"), /^\/\?sso_error=/);
  });
});

test("OIDC_PROVIDER_2FA on: the bound admin's SSO sign-in skips the hub's own second step; SSO off answers 404", async (t) => {
  const fake = await startFakeProvider();
  const hub = await startHub({ port: 18760, env: oidcEnv(fake, { OIDC_PROVIDER_2FA: "on", OIDC_CLIENT_SECRET: "" }) });
  const plain = await startHub({ port: 18761 });
  t.after(async () => {
    await hub.stop();
    await plain.stop();
    fake.close();
  });
  await hub.claim(PASSWORD);
  const db = new DatabaseSync(path.join(hub.dataDir, "appforge.db"));
  db.prepare("UPDATE users SET oidc_key = ? WHERE username = 'aon0829'").run(`${fake.base}|s-joseph`);
  db.close();
  const b = browser(hub);
  const r = await ssoRound(b, fake, { sub: "s-joseph", name: "aon0829" });
  assert.equal(r.location, "/");
  assert.equal((await b.api("GET", "/api/auth/me")).json.security.sessionKind, "sso");
  assert.equal(fake.tokenForms.at(-1).client_secret, undefined, "a public client sends no secret");

  assert.equal((await plain.api("GET", "/api/auth/status")).json.ssoEnabled, false);
  assert.equal((await plain.api("GET", "/api/auth/oidc/start")).status, 404);
  assert.match(plain.log, /single sign-on is off/);
});

test("generated apps: the hub verifies only argon2id within the cost bound (S-PASS-7)", async () => {
  const signin = await import("../lib/aon-signin/index.js");
  const hash = await signin.hashPassword(PASSWORD);
  const bound = { memory: 65536, time: 4, threads: 4 };
  assert.equal((await signin.verify(PASSWORD, hash, { maxCost: bound })).ok, true);
  const huge = hash.replace("m=19456", "m=4194304");
  assert.equal((await signin.verify(PASSWORD, huge, { maxCost: bound })).ok, false);
});
