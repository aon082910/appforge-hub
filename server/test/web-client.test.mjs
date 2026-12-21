// The web UI's own API client (web/src/lib/api.ts) against the real hub. The other tests build their requests
// by hand, so they cannot see a header the browser client gets wrong.
// Needs the runtime template's packages: cd server/runtime-template && npm ci
import test from "node:test";
import assert from "node:assert/strict";
import { tsImport } from "tsx/esm/api";
import { startHub } from "./helpers.mjs";

const PORT = 21800 + Math.floor(Math.random() * 200);
const realFetch = globalThis.fetch;
let hub;
let api;
/** The requests the client sent: method, path and content type. */
let sent = [];

test.before(async () => {
  hub = await startHub({ port: PORT });
  await hub.claim();
  // What a browser adds to the client's relative, same-origin calls: the host, the session cookie and Origin.
  globalThis.fetch = (url, init = {}) => {
    if (!String(url).startsWith("/")) return realFetch(url, init);
    const headers = new Headers(init.headers);
    sent.push({ method: init.method ?? "GET", path: url, type: headers.get("content-type") });
    headers.set("cookie", hub.cookie);
    headers.set("origin", hub.base);
    return realFetch(hub.base + url, { ...init, headers });
  };
  ({ api } = await tsImport("../../web/src/lib/api.ts", import.meta.url));
});
test.after(async () => {
  globalThis.fetch = realFetch;
  await hub?.stop();
});

/** A failed run shows what the client sent and the hub's log, so a failure that comes only now and then can be explained. */
function explain(t) {
  t.after(() => {
    if (!t.passed) console.error(`sent: ${JSON.stringify(sent)}\nhub log tail:\n${hub.log.slice(-3000)}`);
  });
}

test("Run, Stop, Delete and Sign out work: no JSON content type without a body", async (t) => {
  explain(t);
  const { id } = await api.createProject("Client app", "");
  assert.equal(sent.at(-1).type, "application/json", "a request with a body is still JSON");

  sent = [];
  const run = await api.runProject(id);
  assert.equal(run.crashed, false, `the app crashed on port ${run.port}:\n${run.error}`);
  assert.equal((await api.getProject(id)).running, true);

  await api.stopProject(id);
  assert.equal((await api.getProject(id)).running, false);

  await api.deleteProject(id);
  assert.deepEqual(await api.listProjects(), []);

  await api.logout();
  await assert.rejects(api.me());

  assert.deepEqual(sent.filter((r) => r.type !== null), []);
});
