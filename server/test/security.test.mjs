// Spawns the real server (via tsx) on a temp data folder. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18500 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-"));
const webDist = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-web-"));
fs.writeFileSync(path.join(webDist, "index.html"), "<html></html>");
let proc;
let cookie = "";

async function api(method, url, { body, headers = {} } = {}) {
  const r = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { /* not json */ }
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return { status: r.status, json, text };
}

test.before(async () => {
  proc = spawn(process.execPath, [path.join(serverDir, "node_modules", "tsx", "dist", "cli.mjs"), "src/index.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(PORT),
      APPFORGE_DATA_DIR: dataDir,
      APPFORGE_WEB_DIST: webDist,
      APPFORGE_SECRET: "change-me-in-production",
      OPENAI_API_KEY: "sk-test-should-not-leak",
    },
    stdio: process.env.TEST_VERBOSE ? "inherit" : "ignore",
  });
  for (let i = 0; i < 240; i++) {
    try { await fetch(BASE + "/api/auth/status"); return; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  throw new Error("server did not start");
});
test.after(() => proc.kill());

test("the placeholder secret is replaced; a token signed with it is useless", async () => {
  const s = fs.readFileSync(path.join(dataDir, "session-secret"), "utf8");
  assert.ok(s.length >= 32 && s !== "change-me-in-production");
  const forged = jwt.sign({ sub: "admin" }, "change-me-in-production");
  const r = await fetch(BASE + "/api/auth/me", { headers: { cookie: `appforge_session=${forged}` } });
  assert.equal(r.status, 401);
});

test("setup, then a token for a user that does not exist is refused", async () => {
  assert.equal((await api("POST", "/api/auth/setup", { body: { username: "joe", password: "a-long-password" } })).status, 200);
  assert.equal((await api("GET", "/api/auth/me")).status, 200);
  const secret = fs.readFileSync(path.join(dataDir, "session-secret"), "utf8").trim();
  const ghost = jwt.sign({ sub: "ghost" }, secret);
  const r = await fetch(BASE + "/api/auth/me", { headers: { cookie: `appforge_session=${ghost}` } });
  assert.equal(r.status, 401);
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
  const info = JSON.parse(await r.text());
  assert.equal(info.hasKey, false, "server environment leaked into the generated app");
  assert.equal(info.cookie, "", "admin cookie reached the generated app");
  assert.equal(r.headers.get("set-cookie"), null, "generated app set a cookie on the admin origin");
  if (process.allowedNodeEnvironmentFlags.has("--permission")) assert.equal(info.canReadAdminDb, false, "generated app read the admin database");
});
