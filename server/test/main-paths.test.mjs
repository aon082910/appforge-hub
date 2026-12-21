// Main-path tests: first-run setup, login and logout, project create/read/update/delete,
// project files, AI settings and the download. No test calls an AI provider.
// Spawns the real server (via tsx) on a temp data folder. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { startHub } from "./helpers.mjs";

// security.test.mjs uses 18500-18899; node --test runs files in parallel, so stay clear of it.
const PORT = 20500 + Math.floor(Math.random() * 400);
let hub;
let dataDir;
const api = (method, url, opts) => hub.api(method, url, opts);

test.before(async () => {
  hub = await startHub({ port: PORT, env: { APPFORGE_SECRET: "" } });
  dataDir = hub.dataDir;
});
test.after(() => hub.stop());

test("before setup: setup is required and the API is closed", async () => {
  assert.deepEqual((await api("GET", "/api/auth/status")).json, { setupRequired: true, setupLocal: true, ssoEnabled: false });
  for (const url of ["/api/projects", "/api/settings", "/api/auth/me", "/preview/abc/"]) {
    assert.equal((await api("GET", url)).status, 401, url);
  }
  assert.equal((await api("POST", "/api/projects", { body: { name: "x" } })).status, 401);
  // The first account has no password: nothing signs in until it is claimed.
  assert.equal((await api("POST", "/api/auth/login", { body: { username: "aon0829", password: "a-long-password-123" } })).status, 401);
});

test("setup claims the one admin with the setup code and cannot be run again", async () => {
  const code = await hub.hubCode();
  const short = await api("POST", "/api/auth/setup", { body: { username: "aon0829", code, password: "short", repeat: "short" } });
  assert.equal(short.status, 400, short.text);
  // S-SETUP-9: the too-short password did not use up the code.
  const s = await api("POST", "/api/auth/setup", {
    body: { username: "aon0829", code, password: "a-long-password-123", repeat: "a-long-password-123" },
  });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual((await api("GET", "/api/auth/me")).json, {
    username: "aon0829",
    security: { sessionKind: "password", totp: false, backupCodesLeft: 0, ssoBound: false, ssoEnabled: false },
  });
  assert.deepEqual((await api("GET", "/api/auth/status")).json, { setupRequired: false, setupLocal: true, ssoEnabled: false });

  // A second setup, with or without a session, does not create another admin.
  const again = { username: "eve", code, password: "eves-password-123", repeat: "eves-password-123" };
  assert.equal((await api("POST", "/api/auth/setup", { body: again })).status, 400);
  assert.equal((await api("POST", "/api/auth/setup", { body: again, auth: false })).status, 400);
  assert.equal((await api("POST", "/api/auth/login", { body: { username: "eve", password: "eves-password-123" }, auth: false })).status, 401);
});

test("logout, then login with the wrong and the right password", async () => {
  assert.equal((await api("POST", "/api/auth/logout")).status, 200);
  assert.equal((await api("GET", "/api/auth/me")).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { body: { username: "aon0829", password: "wrong-password" } })).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { body: { username: "aon0829", password: "a-long-password-123" } })).status, 200);
  assert.equal((await api("GET", "/api/auth/me")).status, 200);
});

let projectId;

test("create a project, then read it back and find it in the list", async () => {
  assert.equal((await api("POST", "/api/projects", { body: { name: "  " } })).status, 400);
  const c = await api("POST", "/api/projects", { body: { name: "Todo App", description: "a list" } });
  assert.equal(c.status, 200, c.text);
  projectId = c.json.id;

  const g = await api("GET", `/api/projects/${projectId}`);
  assert.equal(g.status, 200);
  assert.equal(g.json.name, "Todo App");
  assert.equal(g.json.running, false);
  assert.ok(g.json.files.includes("server.js"), "scaffolded from the runtime template: " + g.json.files.join(","));
  assert.equal(g.json.files.some((f) => f.startsWith("node_modules")), false);

  const list = await api("GET", "/api/projects");
  assert.deepEqual(list.json.map((p) => p.id), [projectId]);
  assert.equal((await api("GET", "/api/projects/nope")).status, 404);
});

test("update project files: write, read back, and bad paths are refused", async () => {
  const w = await api("PUT", `/api/projects/${projectId}/file`, { body: { path: "public/notes.txt", content: "hello" } });
  assert.equal(w.status, 200, w.text);
  const r = await api("GET", `/api/projects/${projectId}/file?path=public/notes.txt`);
  assert.deepEqual(r.json, { path: "public/notes.txt", content: "hello" });
  assert.ok((await api("GET", `/api/projects/${projectId}`)).json.files.includes("public/notes.txt"));

  for (const bad of ["../escape.txt", "/etc/x", "a/../../b"]) {
    assert.equal((await api("PUT", `/api/projects/${projectId}/file`, { body: { path: bad, content: "x" } })).status, 400, bad);
  }
  assert.equal((await api("GET", `/api/projects/${projectId}/file?path=../../appforge.db`)).status, 400);
  assert.equal((await api("GET", `/api/projects/${projectId}/file?path=missing.txt`)).status, 404);
  assert.equal((await api("PUT", "/api/projects/nope/file", { body: { path: "a.txt", content: "x" } })).status, 404);
  assert.equal((await api("PUT", `/api/projects/${projectId}/file`, { body: { path: "a.txt" } })).status, 400);
});

/** The files of a zip by name, read through its central directory, with sizes and checksums verified. */
function unzip(buf) {
  const files = {};
  const end = buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  assert.notEqual(end, -1, "zip is complete");
  let at = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50, "central directory entry");
    const [method, crc, packed, size] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 20), buf.readUInt32LE(at + 24)];
    const [nameLen, extraLen, commentLen] = [28, 30, 32].map((o) => buf.readUInt16LE(at + o));
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + packed);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    assert.equal(data.length, size, name);
    assert.equal(zlib.crc32(data), crc, name);
    files[name] = data;
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

test("download gives a zip of the project", async () => {
  const dir = path.join(dataDir, "projects", projectId);
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "x", "index.js"), "x");
  fs.writeFileSync(path.join(dir, "data.sqlite"), "private data");
  fs.writeFileSync(path.join(dir, "empty.txt"), "");
  const d = await api("GET", `/api/projects/${projectId}/download`);
  assert.equal(d.status, 200);
  assert.equal(d.headers.get("content-type"), "application/zip");
  assert.match(d.headers.get("content-disposition"), /todo-app\.zip/);
  const files = unzip(d.buf);
  // Every project file, sub-folders included, byte for byte; never node_modules or the app's database.
  const wanted = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .filter((n) => !n.startsWith("node_modules/") && !n.startsWith("data.sqlite"));
  assert.deepEqual(Object.keys(files).sort(), wanted.sort());
  assert.ok(wanted.includes("server.js") && wanted.some((n) => n.startsWith("public/")), wanted.join(","));
  for (const n of wanted) assert.ok(files[n].equals(fs.readFileSync(path.join(dir, n))), n);
});

test("AI settings: chat needs a provider; a saved key is never sent back and a blank one keeps it", async () => {
  assert.deepEqual((await api("GET", "/api/settings")).json, { provider: "none", baseUrl: "", model: "", apiKeySet: false });
  assert.equal((await api("POST", `/api/projects/${projectId}/chat`, { body: { message: "make a todo app" } })).status, 400);

  assert.equal((await api("PUT", "/api/settings", { body: { ai_provider: "anthropic", ai_model: "test-model", ai_api_key: "sk-test-secret" } })).status, 200);
  let s = await api("GET", "/api/settings");
  assert.deepEqual(s.json, { provider: "anthropic", baseUrl: "", model: "test-model", apiKeySet: true });
  assert.doesNotMatch(s.text, /sk-test-secret/);

  await api("PUT", "/api/settings", { body: { ai_api_key: "", ai_model: "other-model" } });
  s = await api("GET", "/api/settings");
  assert.equal(s.json.apiKeySet, true, "a blank key field keeps the saved key");
  assert.equal(s.json.model, "other-model");
});

test("delete a project, then it and its folder are gone", async () => {
  const dir = path.join(dataDir, "projects", projectId);
  assert.ok(fs.existsSync(dir), "project folder exists before delete: " + dir);
  assert.equal((await api("DELETE", `/api/projects/${projectId}`)).status, 200);
  assert.equal((await api("GET", `/api/projects/${projectId}`)).status, 404);
  assert.deepEqual((await api("GET", "/api/projects")).json, []);
  assert.equal(fs.existsSync(dir), false);
});
