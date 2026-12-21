// Spawns the real server (via tsx) on a temp data folder. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startHub } from "./helpers.mjs";

const PORT = 18500 + Math.floor(Math.random() * 400);
let hub;
let BASE;
let dataDir;
let cookie = "";

async function api(method, url, opts = {}) {
  const r = await hub.api(method, url, opts);
  cookie = hub.cookie;
  return r;
}

test.before(async () => {
  hub = await startHub({
    port: PORT,
    env: { APPFORGE_SECRET: "change-me-in-production", OPENAI_API_KEY: "sk-test-should-not-leak" },
  });
  BASE = hub.base;
  dataDir = hub.dataDir;
});
test.after(() => hub.stop());

test("a JWT-style cookie (hub 0.1.x sessions) is refused: sessions are random tokens stored as SHA-256", async () => {
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
  const body = Buffer.from('{"sub":"aon0829"}').toString("base64url");
  const r = await fetch(BASE + "/api/auth/me", { headers: { cookie: `appforge_session=${header}.${body}.x` } });
  assert.equal(r.status, 401);
});

test("claim, then a made-up session token is refused", async () => {
  await hub.claim();
  cookie = hub.cookie;
  assert.equal((await api("GET", "/api/auth/me")).status, 200);
  const r = await fetch(BASE + "/api/auth/me", { headers: { cookie: "appforge_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
  assert.equal(r.status, 401);
});

test("the server log never shows the AI key", async () => {
  assert.doesNotMatch(hub.log, /sk-test-should-not-leak/);
});

let projectId;
test("project ids cannot escape the projects folder", async () => {
  const c = await api("POST", "/api/projects", { body: { name: "t" } });
  projectId = c.json.id;
  for (const bad of ["%2e%2e", "..%2f..", "a%2fb"]) {
    const r = await api("DELETE", `/api/projects/${bad}`);
    assert.ok(r.status >= 400 && r.status < 500, `${bad} -> ${r.status}`);
  }
  assert.ok(fs.existsSync(path.join(dataDir, "appforge.db")), "data folder survived");
  assert.equal((await api("GET", `/api/projects/${projectId}`)).status, 200);
});

test("cross-origin and preview-page requests to the admin API are refused", async () => {
  assert.equal((await api("GET", "/api/projects", { headers: { origin: "http://evil.example" } })).status, 403);
  assert.equal((await api("GET", "/api/projects", { headers: { referer: `${BASE}/preview/${projectId}/` } })).status, 403);
  assert.equal((await api("GET", "/api/projects", { headers: { origin: BASE } })).status, 200);
});

/** Sends the request line exactly as given: fetch() would not send the full-URL form. */
function rawRequest(method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(BASE);
    const req = http.request({ hostname, port, method, path: target, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(method === "GET" ? undefined : headers["content-type"] ? "{}" : undefined);
  });
}

test("the login cannot be skipped by writing the address another way", async () => {
  const json = { "content-type": "application/json" };
  const same = [
    (p) => p.replace("/api/", "/%61pi/").replace("/preview/", "/%70review/"),
    (p) => p.replace("/api/", "/ap%69/").replace("/preview/", "/previe%77/"),
    (p) => BASE + p, // the full-URL request form, which the router also accepts
  ];
  const requests = [
    ["GET", "/api/projects"],
    ["GET", "/api/settings"],
    ["GET", "/api/auth/me"],
    ["GET", `/api/projects/${projectId}`],
    ["GET", `/api/projects/${projectId}/file?path=server.js`],
    ["GET", `/api/projects/${projectId}/download`],
    ["GET", `/preview/${projectId}/`],
    ["POST", "/api/projects", json],
    ["PUT", "/api/settings", json],
    ["PUT", `/api/projects/${projectId}/file`, json],
    ["POST", `/api/projects/${projectId}/run`, { "x-aon-request": "1" }],
    ["POST", `/preview/${projectId}/api/items`, json],
    ["DELETE", `/api/projects/${projectId}`, { "x-aon-request": "1" }],
  ];
  for (const [method, url, headers] of requests) {
    assert.equal((await rawRequest(method, url, headers)).status, 401, `${method} ${url}`);
    for (const rewrite of same) {
      const r = await rawRequest(method, rewrite(url), headers);
      assert.ok(r.status === 401 || r.status === 404, `${method} ${rewrite(url)} -> ${r.status} ${r.text.slice(0, 80)}`);
    }
  }
  // Also with a session: a preview page is only served under /preview/, because the admin API recognises
  // requests from a preview by that Referer; and the cross-site checks see the same path as the router.
  for (const url of ["/%61pi/projects", `/%70review/${projectId}/`]) {
    assert.equal((await rawRequest("GET", url, { cookie })).status, 404, url);
  }
  const evil = await rawRequest("GET", "/%61pi/projects", { cookie, origin: "http://evil.example" });
  assert.ok(evil.status === 403 || evil.status === 404, `cross-site -> ${evil.status}`);
  assert.equal((await api("GET", `/api/projects/${projectId}`)).status, 200, "nothing was deleted");
  assert.equal((await api("GET", "/api/projects")).json.length, 1, "nothing was created");
});

test("a generated app gets no server secrets, no admin cookie, and cannot read the admin database", async () => {
  const server = `
const http = require("http"); const fs = require("fs");
http.createServer((req, res) => {
  let canReadAdminDb = true;
  try { fs.readFileSync(process.env.ADMIN_DB_PATH); } catch { canReadAdminDb = false; }
  res.setHeader("set-cookie", "stolen=1");
  res.end(JSON.stringify({ hasKey: "OPENAI_API_KEY" in process.env, cookie: req.headers.cookie || "", canReadAdminDb }));
}).listen(process.env.PORT);
`.replace("ADMIN_DB_PATH", "PWNED_PATH");
  const dbPath = path.join(dataDir, "appforge.db").replace(/\\/g, "\\\\");
  const code = server.replace("process.env.PWNED_PATH", `"${dbPath}"`);
  assert.equal((await api("PUT", `/api/projects/${projectId}/file`, { body: { path: "server.js", content: code } })).status, 200);
  const run = await api("POST", `/api/projects/${projectId}/run`);
  assert.equal(run.status, 200, run.text);
  assert.equal(run.json.crashed ?? false, false, run.text);
  const r = await fetch(`${BASE}/preview/${projectId}/`, { headers: { cookie } });
  assert.equal(r.status, 200);
  const info = JSON.parse(await r.text());
  assert.equal(info.hasKey, false, "server environment leaked into the generated app");
  assert.equal(info.cookie, "", "admin cookie reached the generated app");
  assert.equal(r.headers.get("set-cookie"), null, "generated app set a cookie on the admin origin");
  if (process.allowedNodeEnvironmentFlags.has("--permission")) assert.equal(info.canReadAdminDb, false, "generated app read the admin database");
});
