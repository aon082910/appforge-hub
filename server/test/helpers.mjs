// Test helpers: start the real hub (via tsx) on a temp data folder, read its log, call its API with a cookie jar.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HUB_CODE = /AppForge-Hub: first login setup code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/;
const APP_CODE = /AppForge-Hub: app .* \(([A-Za-z0-9_-]+)\) first login setup code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/;

/**
 * Starts a hub. Each file uses its own port range (node --test runs files in parallel).
 * @param {{ port: number, dataDir?: string, env?: Record<string, string> }} opts
 */
export async function startHub({ port, dataDir, env = {} }) {
  dataDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "appforge-"));
  const webDist = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-web-"));
  fs.writeFileSync(path.join(webDist, "index.html"), "<html></html>");
  const childEnv = { ...process.env, PORT: String(port), APPFORGE_DATA_DIR: dataDir, APPFORGE_WEB_DIST: webDist, ...env };
  for (const k of ["AI_PROVIDER", "AI_API_KEY", "AI_BASE_URL", "AI_MODEL", "TRUSTED_PROXIES", "AUTH_USERNAME", "CORS_ORIGINS"]) {
    if (!(k in env)) delete childEnv[k];
  }
  // One process (tsx as a loader, not its CLI wrapper), so stop() ends the hub itself.
  const proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: serverDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  const hub = new Hub(proc, `http://127.0.0.1:${port}`, dataDir);
  for (let i = 0; i < 240; i++) {
    try {
      await fetch(hub.base + "/api/auth/status", { signal: AbortSignal.timeout(2000) });
      return hub;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  await hub.stop();
  throw new Error("server did not start:\n" + hub.log);
}

/**
 * Linux only: the signal masks and each thread's name, state and wait channel of a process that ignored SIGTERM,
 * so a CI log shows whether the signal is still pending, blocked, or was handled and the exit then stalled.
 */
function procState(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    let out = status.split("\n").filter((l) => /^(State|Threads|SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt):/.test(l)).join("\n") + "\n";
    for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
      const read = (f) => fs.readFileSync(`/proc/${pid}/task/${tid}/${f}`, "utf8").trim();
      out += `thread ${tid} ${read("comm")} state ${read("stat").split(") ")[1]?.[0]} wchan ${read("wchan")}\n`;
    }
    return out;
  } catch {
    return "";
  }
}

export class Hub {
  constructor(proc, base, dataDir) {
    this.proc = proc;
    this.base = base;
    this.dataDir = dataDir;
    this.log = "";
    this.cookie = "";
    /** Other cookies of the hub (the second-step and single sign-on cookies), sent back like a browser. */
    this.jar = new Map();
    const take = (d) => {
      this.log += d.toString();
      if (process.env.TEST_VERBOSE) process.stdout.write(d);
    };
    proc.stdout.on("data", take);
    proc.stderr.on("data", take);
  }

  /**
   * Ends the hub and resolves once its process has exited. A child that is still running keeps the test file's
   * process alive, and `node --test` waits for that file forever (CI run 50637178338 hung for 47 minutes after
   * all tests passed). So: SIGTERM, wait up to `graceMs`, then SIGKILL, and say so loudly in the test output.
   */
  async stop(graceMs = 5000) {
    const proc = this.proc;
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      let timer;
      const late = await Promise.race([
        exited.then(() => false),
        new Promise((resolve) => (timer = setTimeout(() => resolve(true), graceMs))),
      ]);
      clearTimeout(timer);
      if (late) {
        console.error(
          `hub pid ${proc.pid} (${this.base}) did not exit ${graceMs} ms after SIGTERM; sending SIGKILL.\n` +
            procState(proc.pid) +
            `Log tail:\n${this.log.slice(-2000)}`
        );
        proc.kill("SIGKILL");
        await exited;
      }
    }
    proc.stdout.destroy();
    proc.stderr.destroy();
  }

  /** The newest setup code the hub logged for itself, waiting up to 10 s for one after `since` (log length). */
  async hubCode(since = 0) {
    return this.#waitFor(() => {
      const all = [...this.log.slice(since).matchAll(new RegExp(HUB_CODE, "g"))];
      return all.length ? all[all.length - 1][1] : null;
    });
  }

  /** The newest setup code the hub logged for a generated app. */
  async appCode(projectId, since = 0) {
    return this.#waitFor(() => {
      const all = [...this.log.slice(since).matchAll(new RegExp(APP_CODE, "g"))].filter((m) => m[1] === projectId);
      return all.length ? all[all.length - 1][2] : null;
    });
  }

  async #waitFor(fn) {
    for (let i = 0; i < 100; i++) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("no setup code in the log:\n" + this.log);
  }

  /**
   * Calls the hub. Bodies go as JSON; body-less writes send X-AoN-Request: 1 like a script would (S-CSRF-2).
   * The cookie jar keeps the hub session unless auth is false.
   */
  async api(method, url, { body, headers = {}, auth = true, raw = false } = {}) {
    const h = { ...(body !== undefined ? { "content-type": "application/json" } : { "x-aon-request": "1" }) };
    const sent = [auth ? this.cookie : "", ...[...this.jar].map(([k, v]) => `${k}=${v}`)].filter(Boolean);
    if (sent.length) h.cookie = sent.join("; ");
    const r = await fetch(this.base + url, {
      method,
      headers: { ...h, ...headers },
      body: body !== undefined ? (raw ? body : JSON.stringify(body)) : undefined,
      redirect: "manual",
    });
    const buf = Buffer.from(await r.arrayBuffer());
    const text = buf.toString("utf8");
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    const sc = r.headers.get("set-cookie");
    for (const line of r.headers.getSetCookie()) {
      const m = /^([^=]+)=([^;]*)/.exec(line);
      if (!m) continue;
      if (m[1] === "appforge_session") {
        if (auth) this.cookie = m[2] ? `appforge_session=${m[2]}` : "";
      } else if (m[2]) this.jar.set(m[1], m[2]);
      else this.jar.delete(m[1]);
    }
    return { status: r.status, json, text, buf, headers: r.headers, setCookie: sc, location: r.headers.get("location") ?? "" };
  }

  /** The address a browser ends up at for a running app's preview: with this hub session's ticket in it, no cookie needed. */
  async previewUrl(id) {
    const r = await fetch(`${this.base}/preview/${id}/`, { headers: { cookie: this.cookie }, redirect: "manual" });
    if (r.status !== 302) throw new Error(`no preview address: ${r.status} ${await r.text()}`);
    return this.base + r.headers.get("location");
  }

  /** Claims the hub's first account with the logged setup code. */
  async claim(password = "a-long-password-123", username = "aon0829") {
    const code = await this.hubCode();
    const r = await this.api("POST", "/api/auth/setup", { body: { username, code, password, repeat: password } });
    if (r.status !== 200) throw new Error(`claim failed: ${r.status} ${r.text}`);
    return r;
  }
}
