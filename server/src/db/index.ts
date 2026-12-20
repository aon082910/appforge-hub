import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../util/paths.js";

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, "appforge.db"));
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  port INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- AoN Sign-In S-SESS-3: only the SHA-256 of a session token is stored. Times are Unix seconds.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
`);

// AoN Sign-In S-ACCT-3: every account has a role. Before 0.2.0 the hub had one account, always the admin.
// An empty password_hash means the account waits for its setup code (S-SETUP-1).
const userColumns = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
if (!userColumns.some((c) => c.name === "role")) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
}

// AoN Sign-In 2.0.1. Second step (S-2FA-*): on when totp_secret is set; the secret is sealed with a key kept in
// its own file (auth/secondStep.ts). totp_last_step is the step of the last accepted code (no replay);
// backup_codes is a JSON list of SHA-256 hashes. Single sign-on (S-OIDC-*): oidc_key is "<issuer>|<sub>",
// bound only by hand. sessions.kind is how a session was made: 'password' or 'sso'.
const addColumns: [string, string][] = [
  ["totp_secret", "TEXT"],
  ["totp_pending", "TEXT"],
  ["totp_last_step", "INTEGER NOT NULL DEFAULT 0"],
  ["backup_codes", "TEXT"],
  ["oidc_key", "TEXT"],
];
for (const [name, type] of addColumns) {
  if (!userColumns.some((c) => c.name === name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_oidc_key ON users(oidc_key) WHERE oidc_key IS NOT NULL");
const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
if (!sessionColumns.some((c) => c.name === "kind")) {
  db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'password'");
}

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string) {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

export function getAllSettings(): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM settings").all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
