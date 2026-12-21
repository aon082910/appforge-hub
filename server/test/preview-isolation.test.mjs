// A generated app is AI-written code. Its pages must never run on the hub's own origin, where they could call the
// admin API with the signed-in user's session (possible up to 0.5.2: a no-referrer fetch, history.pushState and
// parent.fetch each got past the Referer check). A browser keeps them apart because of "CSP: sandbox" without
// allow-same-origin; these tests check that header on every answer, and what the hub does with the requests such a
// page can still make: "Origin: null" and no cookies.
import test from "node:test";
import assert from "node:assert/strict";
import { startHub } from "./helpers.mjs";

const PORT = 22700 + Math.floor(Math.random() * 200);
/** Headers a browser would apply to the hub's whole origin, or that would open or close the app to other origins. */
const ORIGIN_WIDE = [
  "set-cookie", "clear-site-data", "strict-transport-security", "nel", "report-to", "reporting-endpoints", "alt-svc",
  "service-worker-allowed", "accept-ch", "www-authenticate", "secure-session-registration", "access-control-allow-origin",
  "cross-origin-resource-policy",
];
const APP = `
const http = require("http");
const ORIGIN_WIDE = ${JSON.stringify(ORIGIN_WIDE)};
http.createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname === "/csp") res.setHeader("content-security-policy", "default-src 'self'");
  if (pathname === "/open") { res.setHeader("access-control-allow-origin", "*"); res.setHeader("cross-origin-resource-policy", "same-origin"); }
  if (pathname === "/origin-wide") for (const h of ORIGIN_WIDE) res.setHeader(h, "x");
  if (pathname === "/in") res.setHeader("set-cookie", "APP_COOKIE=abc; Path=/; HttpOnly");
  if (pathname === "/out") res.setHeader("set-cookie", "APP_COOKIE=; Path=/; Max-Age=0");
  if (pathname === "/echo") return res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  if (pathname === "/missing") res.statusCode = 404;
  if (pathname === "/error") res.statusCode = 500;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end("<!DOCTYPE html><html><head><title>caf\\u00e9</title></head></html>");
}).listen(process.env.PORT);`;

let hub;
let id;
let other;

async function runApp(name) {
  const app = (await hub.api("POST", "/api/projects", { body: { name } })).json.id;
  const content = APP.replaceAll("APP_COOKIE", `afapp_${app}`);
  assert.equal((await hub.api("PUT", `/api/projects/${app}/file`, { body: { path: "server.js", content } })).status, 200);
  assert.equal((await hub.api("POST", `/api/projects/${app}/run`)).json.crashed, false);
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${hub.base}/preview/${app}/`, { headers: { cookie: hub.cookie } })).status !== 502) return app;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("app did not answer");
}

/** A request as the sandboxed page's own script sends it. */
const fromPage = (url, init = {}) =>
  fetch(url, { redirect: "manual", ...init, headers: { origin: "null", "sec-fetch-site": "cross-site", ...init.headers } });

test.before(async () => {
  hub = await startHub({ port: PORT, env: { CORS_ORIGINS: "https://phone.example" } });
  await hub.claim();
  id = await runApp("Isolated app");
  other = await runApp("Other app");
});
test.after(() => hub?.stop());

test("every answer of a generated app is sandboxed into an opaque origin, also in its own tab", async () => {
  for (const sub of ["", "page?x=1", "csp", "open", "missing", "error", "echo"]) {
    const r = await fetch(`${hub.base}/preview/${id}/${sub}`, { headers: { cookie: hub.cookie } });
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /(^|, )sandbox allow-scripts /, `/${sub} has no sandbox: "${csp}"`);
    assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|escape-sandbox/, `/${sub}`);
    if (sub === "csp") assert.match(csp, /default-src 'self'/, "the app's own policy still counts");
  }
});

test("an app's answer cannot change the hub's origin: only known harmless headers pass", async () => {
  const r = await fetch((await hub.previewUrl(id)) + "origin-wide");
  assert.equal(r.status, 200);
  assert.deepEqual(ORIGIN_WIDE.filter((h) => r.headers.has(h)), []);
  assert.match(r.headers.get("content-type"), /text\/html/);
  assert.match(r.headers.get("vary"), /Origin/);
});

test("the page's requests to the admin API are refused", async () => {
  // No cookies: what a browser sends from an opaque origin. With the cookie too, in case one ever slipped through.
  for (const headers of [{}, { cookie: hub.cookie }]) {
    for (const [method, url] of [["GET", "/api/projects"], ["GET", "/api/settings"], ["POST", "/api/projects"], ["DELETE", `/api/projects/${id}`]]) {
      const r = await fromPage(hub.base + url, { method, headers: { "x-aon-request": "1", ...headers } });
      assert.equal(r.status, 403, `${method} ${url}`);
      assert.equal(r.headers.get("access-control-allow-origin"), null);
    }
  }
  const plain = await fetch(hub.base + "/api/projects"); // a no-cors GET has no Origin
  assert.equal(plain.status, 401);
  assert.equal((await hub.api("GET", "/api/projects")).json.length, 2);
});

test("only the hub session opens a preview, and its ticket opens that app only", async () => {
  const address = await hub.previewUrl(id);
  assert.match(address, new RegExp(`/preview-app/${id}/[A-Za-z0-9_-]{43}/$`));
  assert.equal(await hub.previewUrl(id), address, "a reload keeps its ticket");
  assert.equal((await fromPage(address)).status, 200, "no cookie needed");
  const ticket = address.split("/").at(-2);
  assert.notEqual((await hub.previewUrl(other)).split("/").at(-2), ticket);

  assert.equal((await fetch(`${hub.base}/preview/${id}/`, { redirect: "manual" })).status, 401);
  for (const bad of [`${other}/${ticket}/`, `${id}/${"A".repeat(43)}/`, `${id}/x/`]) {
    assert.equal((await fromPage(`${hub.base}/preview-app/${bad}`)).status, 404, bad);
  }
  assert.equal((await fromPage(address.replace("/preview-app/", "/%70review-app/"))).status, 404);
  // An old address opened as a page goes back to the entry address, which asks for the hub session.
  const old = await fetch(`${hub.base}/preview-app/${id}/old/a/b?c=1`, { redirect: "manual", headers: { accept: "text/html" } });
  assert.equal(old.headers.get("location"), `/preview/${id}/a/b?c=1`);

  assert.ok(hub.log.includes(`/preview-app/${id}/...`), "the address is in the log");
  assert.ok(!hub.log.includes(ticket), "the ticket is not");
});

test("the page can use its own app: CORS answers for the opaque origin only", async () => {
  const address = await hub.previewUrl(id);
  // With CORS_ORIGINS set the CORS plugin answers preflights itself; the preview's must still work.
  const pre = await fromPage(address + "echo", {
    method: "OPTIONS",
    headers: { "access-control-request-method": "PUT", "access-control-request-headers": "content-type,x-mine" },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "null");
  assert.equal(pre.headers.get("access-control-allow-methods"), "PUT");
  assert.equal(pre.headers.get("access-control-allow-headers"), "content-type,x-mine");

  const r = await fromPage(address + "echo?q=a%20b&n=1", { method: "PUT", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(r.headers.get("access-control-allow-origin"), "null");
  assert.equal(r.headers.get("access-control-allow-credentials"), "true");
  const seen = await r.json();
  assert.equal(seen.url, "/echo?q=a%20b&n=1", "path and query arrive as sent");
  assert.equal(seen.headers.origin, hub.base, "the app sees its own page as same-origin");
  assert.equal(seen.headers["sec-fetch-site"], "same-origin");
  assert.equal(seen.headers.referer, undefined);

  const evil = await fromPage(address + "open", { headers: { origin: "http://evil.example", referer: address } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null, "not even when the app allows every site");
  assert.equal((await fromPage(address + "open")).headers.get("cross-origin-resource-policy"), null);
  assert.equal(evil.headers.get("referrer-policy"), "no-referrer", "links to other sites never send the ticket");
  const kept = await (await fromPage(address + "echo", { method: "POST", headers: { origin: "http://evil.example" } })).json();
  assert.equal(kept.headers.origin, "http://evil.example", "another site's Origin reaches the app, which refuses it");
});

test("the app's sign-in cookie stays on the hub, per app and until the app removes it", async () => {
  const address = await hub.previewUrl(id);
  const cookie = async (base) => (await (await fromPage(base + "echo")).json()).headers.cookie;
  const signedIn = await fromPage(address + "in", { method: "POST" });
  assert.equal(signedIn.headers.get("set-cookie"), null);
  assert.equal(await cookie(address), `afapp_${id}=abc`);
  assert.equal(await cookie(await hub.previewUrl(other)), undefined);
  await fromPage(address + "out", { method: "POST" });
  assert.equal(await cookie(address), undefined);
});

test("HTML gets the storage stand-in, after the doctype and with its text unharmed", async () => {
  const page = await (await fromPage(await hub.previewUrl(id))).text();
  assert.equal(page, '<!DOCTYPE html><script src="/preview-storage.js"></script><html><head><title>café</title></head></html>');
  const js = await fetch(hub.base + "/preview-storage.js");
  assert.match(js.headers.get("content-type"), /javascript/);
  // Run it the way a sandboxed page does: storage throws first.
  const denied = { get() { throw new Error("SecurityError"); }, configurable: true };
  const window = Object.defineProperties({}, { localStorage: denied, sessionStorage: denied });
  const document = Object.defineProperty({}, "cookie", denied);
  new Function("window", "document", await js.text())(window, document);
  const s = window.localStorage;
  s.setItem("a", 1);
  s.b = "two";
  assert.deepEqual([s.getItem("a"), s.getItem("b"), s.a, s.length, s.getItem("no"), s.no, Object.keys(s)], ["1", "two", "1", 2, null, undefined, ["a", "b"]]);
  s.removeItem("a");
  assert.equal(s.length, 1);
  assert.equal(window.sessionStorage.length, 0);
  assert.equal(document.cookie, "");
});

test("signing out of the hub ends its previews", async () => {
  const address = await hub.previewUrl(id);
  assert.equal((await fromPage(address)).status, 200);
  assert.equal((await hub.api("POST", "/api/auth/logout")).status, 200);
  assert.equal((await fromPage(address)).status, 404);
});
