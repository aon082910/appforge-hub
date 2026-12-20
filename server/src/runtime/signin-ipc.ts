// How generated apps get the AoN Sign-In module and use it from inside their sandbox.
//
// Generated apps run under Node's permission model (runner.ts). It blocks native addons, so the argon2id
// binding (@node-rs/argon2) cannot load inside an app, and allowing addons would let AI-written code load
// any native file it writes into its own folder, which undoes the sandbox. So an app loads only the
// plain-JavaScript parts of the module (setup code, client address, sessions, rate limit) and asks the hub
// over the child-process IPC channel to check, hash and verify passwords. The hub answers with the same
// vendored module it uses itself, so hub and apps follow one copy of the spec.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db } from "../db/index.js";
import { signin, SIGNIN_MODULE_DIR } from "../auth/aon-signin.js";

const MODULE_SRC = fileURLToPath(SIGNIN_MODULE_DIR);
/** The files an app needs: the module without its tests. */
const MODULE_FILES = ["index.js", "hash.js", "setup.js", "net.js", "session.js", "limit.js", "package.json", "VENDORED.md"];

/** Copies the hub's vendored module into <projectDir>/lib/aon-signin (made when the project is scaffolded). */
export function copySigninModule(projectDir: string) {
  const dest = path.join(projectDir, "lib", "aon-signin");
  fs.mkdirSync(dest, { recursive: true });
  for (const f of MODULE_FILES) fs.copyFileSync(path.join(MODULE_SRC, f), path.join(dest, f));
}

/** Refreshes the module copy of an app made since hub 0.2.0, so it never drifts from the hub's copy. */
export function refreshSigninModule(projectDir: string) {
  if (fs.existsSync(path.join(projectDir, "lib", "aon-signin"))) copySigninModule(projectDir);
}

// The work is argon2id with 19 MiB per hash: run at most two at a time for all apps together.
const MAX_ACTIVE = 2;
const MAX_WAITING = 50;
let active = 0;
const waiting: (() => void)[] = [];

async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_ACTIVE) {
    if (waiting.length >= MAX_WAITING) throw new Error("busy");
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

const MAX_INPUT = signin.MAX_PASSWORD_LEN * 4; // the module's own upper bound for verify
const isText = (v: unknown, max: number): v is string => typeof v === "string" && Buffer.byteLength(v, "utf8") <= max;
const CODE_SHAPE = /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

// An app only ever stores hashes the hub made for it (argon2id, m=19456, t=2, p=1). The module itself accepts
// any cost written in a hash, and the app's code is AI-written: a crafted hash with a huge memory or time cost
// (or a bcrypt cost of 31) would make the hub allocate gigabytes or hold both work slots for hours. So the hub
// verifies only argon2id hashes with bounded costs and answers "no match" for anything else.
const APP_HASH = /^\$argon2id\$v=19\$m=(\d{1,6}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{11,64}\$[A-Za-z0-9+/]{16,128}$/;
function boundedAppHash(stored: string): boolean {
  const m = APP_HASH.exec(stored);
  if (!m) return false;
  const [mem, time, par] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mem >= 8 && mem <= 65536 && time >= 1 && time <= 4 && par >= 1 && par <= 4;
}

// At most 10 setup-code log lines per app in 10 minutes, so an app cannot flood the hub's log. A real app makes
// one code per start, reset or 5 wrong tries; restarting the app starts a new window.
const SETUP_LOG_MAX = 10;
const SETUP_LOG_WINDOW_MS = 10 * 60 * 1000;
const setupLog = new Map<string, { first: number; n: number }>();

/** Starts a new log window for the app (called when the hub starts it). */
export function resetSetupLog(projectId: string) {
  setupLog.delete(projectId);
}

async function run(op: string, args: unknown[], projectId: string): Promise<unknown> {
  switch (op) {
    case "policy": {
      if (!isText(args[0], MAX_INPUT)) return "use at most 256 bytes";
      return signin.checkPolicy(args[0])?.message ?? null;
    }
    case "hash": {
      if (!isText(args[0], MAX_INPUT)) throw new Error("bad input");
      const err = signin.checkPolicy(args[0]);
      if (err) throw new Error(err.message);
      return limited(() => signin.hashPassword(args[0] as string));
    }
    case "verify": {
      if (!isText(args[0], MAX_INPUT) || !isText(args[1], 1024) || !boundedAppHash(args[1])) {
        return { ok: false, needsRehash: false };
      }
      return limited(() => signin.verify(args[0] as string, args[1] as string));
    }
    case "dummy": {
      if (!isText(args[0], MAX_INPUT)) return null;
      await limited(() => signin.verifyDummy(args[0] as string));
      return null;
    }
    case "setup-code": {
      // S-SETUP-3: the app's setup code goes to the hub's own log (docker logs), never into the app log that
      // the hub shows on its Logs page.
      if (typeof args[0] !== "string" || !CODE_SHAPE.test(args[0])) throw new Error("bad code");
      const now = Date.now();
      let w = setupLog.get(projectId);
      if (!w || now - w.first > SETUP_LOG_WINDOW_MS) setupLog.set(projectId, (w = { first: now, n: 0 }));
      if (++w.n > SETUP_LOG_MAX) {
        if (w.n === SETUP_LOG_MAX + 1) console.log(`AppForge-Hub: app ${projectId} made too many setup codes; restart it to get a new one`);
        throw new Error("too many setup codes");
      }
      const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as { name: string } | undefined;
      const name = JSON.stringify((row?.name ?? projectId).slice(0, 60));
      console.log(
        `AppForge-Hub: app ${name} (${projectId}) first login setup code ${args[0]} (enter it on the app's sign-in page from your local network; it works once)`
      );
      return null;
    }
    default:
      throw new Error("unknown op");
  }
}

/** Answers one IPC request from a generated app: { aonSignin: 1, id, op, args } -> { aonSignin: 1, id, result | error }. */
export function serveSigninRequest(proc: ChildProcess, projectId: string, msg: unknown) {
  if (!msg || typeof msg !== "object") return;
  const m = msg as { aonSignin?: unknown; id?: unknown; op?: unknown; args?: unknown };
  if (m.aonSignin !== 1 || typeof m.id !== "number" || typeof m.op !== "string") return;
  const args = Array.isArray(m.args) ? m.args : [];
  run(m.op, args, projectId).then(
    (result) => reply(proc, { aonSignin: 1, id: m.id, result }),
    (err: Error) => reply(proc, { aonSignin: 1, id: m.id, error: err.message })
  );
}

function reply(proc: ChildProcess, msg: object) {
  if (!proc.connected) return;
  try {
    proc.send(msg);
  } catch {
    /* the app exited */
  }
}
