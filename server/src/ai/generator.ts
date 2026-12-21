import fs from "node:fs";
import path from "node:path";
import { isInside } from "../util/paths.js";
import type { AiProvider, ChatMessage } from "./types.js";

// A delimiter-based output format instead of JSON: smaller/local models are
// unreliable at producing valid JSON once file content includes quotes,
// backticks, or literal newlines (observed firsthand against a local Ollama
// model, which emitted an unescaped template literal inside a JSON string).
// Plain markers sidestep escaping entirely -- file content is taken verbatim
// between markers, no matter what characters it contains.
const FILE_START = /^===FILE:\s*(.+?)\s*===$/;
const FILE_END = "===END FILE===";
const SUMMARY_START = "===SUMMARY===";
const SUMMARY_END = "===END SUMMARY===";

// The runtime conventions the model is told about. Apps made before hub 0.2.0 keep their own lib/auth.js
// (bcrypt + JWT, version 1); follow-up chats on them must keep describing that API, or the model writes code
// that calls functions their lib does not have. scaffold.ts authVersion() tells the two apart.
const AUTH_V1 = `- require('./lib/auth') exports { registerUser(email, password), verifyUser(email, password), signToken(user), requireAuth } backed by a pre-existing 'users' table. Use these instead of writing your own auth/password hashing. Set the cookie yourself, e.g. res.cookie('token', signToken(user), { httpOnly: true }).`;

const AUTH_V2 = `- require('./lib/auth') is the app's sign-in (AoN Sign-In Spec). Do NOT write your own login, password hashing, sessions or users table, and do not edit lib/auth.js or lib/aon-signin/. Use it like this in server.js:
    const auth = require('./lib/auth');
    app.use(express.json());
    auth.install(app);   // before your own routes
    app.get('/api/items', auth.requireAuth, (req, res) => { /* req.user = { id, username, role } */ });
  auth.requireAdmin is the same for admin-only routes. install(app) already serves the sign-in page at 'signin' and the routes api/auth/status, api/auth/login, api/auth/logout, api/auth/me, api/auth/password and admin user management (GET/POST api/auth/users, DELETE api/auth/users/:id, PUT api/auth/settings { registration: true|false }).
  Accounts live in the table auth_users (id, username, role); reference them with user_id INTEGER REFERENCES auth_users(id). The first account is the admin and gets its password from a one-time setup code in the AppForge Hub log; never add default users or passwords.
  The frontend checks api/auth/me (or any protected API) and on 401 sends the browser to 'signin'. Sign-out is a POST to api/auth/logout.
  Send writes from the frontend with fetch and Content-Type: application/json (or the header X-AoN-Request: 1); cross-site writes are refused.`;

const DEPS_V1 = "express, bcryptjs, jsonwebtoken, cookie-parser";
const DEPS_V2 = "express, cookie-parser";

export function systemPrompt(authVersion: 1 | 2 = 2): string {
  return `You are AppForge, an AI that generates small self-hosted web apps.

The app runs on Node/Express with these fixed conventions already provided by the runtime (do NOT reimplement them):
- require('./lib/db') gives a ready-to-use SQLite database handle (Node's built-in node:sqlite, same API shape as better-sqlite3: db.exec(sql), db.prepare(sql).run(...params)/.get(...params)/.all(...params)). Create your own tables with db.exec(...) at startup with CREATE TABLE IF NOT EXISTS.
${authVersion === 2 ? AUTH_V2 : AUTH_V1}
- Dependencies already installed and available to require(): ${authVersion === 2 ? DEPS_V2 : DEPS_V1}, plus the built-in node:sqlite. Do not use any other npm package — there is no network access to install more at runtime.
- server.js must read the port from process.env.PORT and call app.listen(port).
- Static frontend files go under public/ and are served automatically by express.static in the starter server.js (keep that line if you keep server.js's structure, or replicate it).
- The app is shown inside AppForge Hub under a longer path, so the frontend must use relative URLs ('api/items', 'signin', 'style.css'), never ones that start with '/'.
- The app's pages run in a browser sandbox. localStorage and sessionStorage are emptied at every page load, and document.cookie, IndexedDB and service workers do not work: keep everything that must last in the SQLite database, through the app's API.
- Keep the frontend as plain HTML/CSS/JS (no build step is run) unless the user explicitly asks for something else.

Respond in EXACTLY this plain-text format — no JSON, no markdown code fences around the whole response:

===SUMMARY===
One or two sentences describing what you built or changed.
===END SUMMARY===
===FILE: server.js===
...complete file contents, verbatim, no escaping...
===END FILE===
===FILE: public/index.html===
...complete file contents, verbatim, no escaping...
===END FILE===

Rules:
- Every file's content goes between its own "===FILE: <path>===" and "===END FILE===" markers, written exactly as it should appear on disk — do not escape quotes, backticks, or newlines, and do not wrap file content in markdown code fences.
- Include ONLY files you are creating or overwriting, each with its COMPLETE new content (never a diff/snippet).
- Paths are relative, no leading slash, no "..".
- Always include a complete, working server.js and public/index.html on the first message that scaffolds the app.
- On follow-up requests, only include the files that actually changed.
- Do not write any text outside the ===SUMMARY=== and ===FILE=== blocks.`;
}

/** The prompt for new apps (auth version 2). */
export const SYSTEM_PROMPT = systemPrompt(2);

export interface GeneratedFile {
  path: string;
  content: string;
}

export interface GenerationResult {
  summary: string;
  files: GeneratedFile[];
}

export function parseGeneration(raw: string): GenerationResult {
  const summaryStart = raw.indexOf(SUMMARY_START);
  const summaryEnd = raw.indexOf(SUMMARY_END);
  const summary =
    summaryStart !== -1 && summaryEnd !== -1
      ? raw.slice(summaryStart + SUMMARY_START.length, summaryEnd).trim()
      : "Updated the app.";

  const lines = raw.split("\n");
  const files: GeneratedFile[] = [];
  let current: { path: string; lines: string[] } | null = null;

  for (const line of lines) {
    const startMatch = line.match(FILE_START);
    if (startMatch) {
      if (current) files.push({ path: current.path, content: current.lines.join("\n") });
      current = { path: startMatch[1].trim(), lines: [] };
      continue;
    }
    if (current && line.trim() === FILE_END) {
      files.push({ path: current.path, content: current.lines.join("\n") });
      current = null;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) files.push({ path: current.path, content: current.lines.join("\n") });

  if (files.length === 0) {
    throw new Error(
      "Model response didn't contain any ===FILE: ...=== blocks. It may not have followed the required format."
    );
  }
  for (const f of files) {
    if (!f.path || f.path.startsWith("/") || f.path.includes("..")) {
      throw new Error(`Refusing unsafe file path: ${f.path}`);
    }
  }
  return { summary, files };
}

export async function generateApp(
  provider: AiProvider,
  history: ChatMessage[],
  onToken?: (t: string) => void,
  authVersion: 1 | 2 = 2
): Promise<GenerationResult> {
  const messages: ChatMessage[] = [{ role: "system", content: systemPrompt(authVersion) }, ...history];
  const raw = await provider.chat(messages, { onToken });
  return parseGeneration(raw);
}

/**
 * The sign-in files of an app are the hub's, not the model's: lib/aon-signin/ is refreshed from the hub at every
 * start, and an AoN Sign-In lib/auth.js ("appforge-auth: 2") is kept, so a model cannot weaken the app's login.
 */
function isProtected(projectDir: string, relPath: string): boolean {
  const p = path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (p === "lib/aon-signin" || p.startsWith("lib/aon-signin/")) return true;
  if (p !== "lib/auth.js") return false;
  try {
    return /appforge-auth:\s*2\b/.test(fs.readFileSync(path.join(projectDir, "lib", "auth.js"), "utf8"));
  } catch {
    return false;
  }
}

export function writeGeneratedFiles(projectDir: string, files: GeneratedFile[]) {
  for (const file of files) {
    if (isProtected(projectDir, file.path)) continue;
    const target = path.join(projectDir, file.path);
    if (!isInside(projectDir, target)) {
      throw new Error(`Refusing to write outside project dir: ${file.path}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, "utf8");
  }
}
