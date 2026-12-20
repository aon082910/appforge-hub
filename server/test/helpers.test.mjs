// Hub.stop() must end a child that ignores SIGTERM: a child left running keeps the test file's process alive
// and node --test waits for it (CI run 50637178338 hung for 47 minutes). On Windows kill() is a hard terminate,
// so there this only checks the normal path; on Linux CI it runs the SIGKILL fallback.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import { Hub } from "./helpers.mjs";

test("stop() kills a child that ignores SIGTERM and waits for it to exit", async () => {
  const proc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const hub = new Hub(proc, "http://127.0.0.1:0", os.tmpdir());
  // Wait until the handler is installed, so SIGTERM really is ignored.
  for (let i = 0; i < 100 && !hub.log.includes("ready"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(hub.log, /ready/);

  const errors = [];
  const consoleError = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  const t0 = Date.now();
  try {
    await hub.stop(500);
  } finally {
    console.error = consoleError;
  }
  assert.ok(Date.now() - t0 < 5000, `stop() took ${Date.now() - t0} ms`);
  assert.ok(proc.exitCode !== null || proc.signalCode !== null, "the child has exited");
  if (process.platform !== "win32") {
    assert.equal(proc.signalCode, "SIGKILL");
    assert.match(errors.join("\n"), /did not exit 500 ms after SIGTERM; sending SIGKILL/);
  }
});

test("stop() on a child that already exited returns at once", async () => {
  const proc = spawn(process.execPath, ["-e", ""], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((r) => proc.once("exit", r));
  const hub = new Hub(proc, "http://127.0.0.1:0", os.tmpdir());
  await hub.stop();
  assert.equal(proc.exitCode, 0);
});
