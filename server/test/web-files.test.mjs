// The hub serves the built web UI: its files, index.html for the UI's own addresses, and nothing outside the folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startHub } from "./helpers.mjs";

const PORT = 22100 + Math.floor(Math.random() * 200);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-web-files-"));
const dist = path.join(root, "dist");
let hub;

/** Sends the path exactly as given: fetch() would resolve the ../ parts itself. */
function get(target, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: "127.0.0.1", port: PORT, path: target, headers }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      })
      .on("error", reject);
  });
}

test.before(async () => {
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<html>the ui</html>");
  fs.writeFileSync(path.join(dist, "assets", "index-a1B2.js"), "console.log('ui')");
  fs.writeFileSync(path.join(dist, "assets", "index-a1B2.css"), "body{}");
  fs.writeFileSync(path.join(dist, ".hidden"), "secret");
  fs.writeFileSync(path.join(root, "outside.txt"), "secret");
  hub = await startHub({ port: PORT, env: { APPFORGE_WEB_DIST: dist } });
});
test.after(async () => {
  await hub?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test("the web UI files are served with their type, and again as not modified", async () => {
  const js = await get("/assets/index-a1B2.js");
  assert.equal(js.status, 200);
  assert.equal(js.text, "console.log('ui')");
  assert.match(js.headers["content-type"], /javascript/);
  assert.match((await get("/assets/index-a1B2.css")).headers["content-type"], /text\/css/);
  assert.equal((await get("/assets/index-a1B2.js", { "if-none-match": js.headers.etag })).status, 304);
});

test("the start page and the UI's own addresses give index.html; unknown API addresses do not", async () => {
  for (const url of ["/", "/settings", "/projects/abc123"]) {
    const r = await get(url);
    assert.equal(r.status, 200, url);
    assert.match(r.headers["content-type"], /text\/html/, url);
    assert.equal(r.text, "<html>the ui</html>", url);
  }
  assert.doesNotMatch((await get("/api/nope")).text, /the ui/);
});

test("hidden files and files outside the web folder are never served", async () => {
  for (const url of ["/.hidden", "/../outside.txt", "/%2e%2e/outside.txt", "/assets/..%2f..%2foutside.txt", "/assets/..%5c..%5coutside.txt"]) {
    assert.doesNotMatch((await get(url)).text, /secret/, url);
  }
});
