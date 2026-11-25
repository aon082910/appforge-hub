import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db } from "../db/index.js";
import { DATA_DIR } from "../util/paths.js";

/**
 * Signing secret for login cookies. APPFORGE_SECRET when it is a real value; otherwise a random one made once and
 * kept in the data folder. It is never a fixed string, so nobody can forge an admin cookie.
 */
function loadSecret(): string {
  const fromEnv = (process.env.APPFORGE_SECRET || "").trim();
  if (fromEnv.length >= 16 && fromEnv !== "change-me-in-production") return fromEnv;
  const file = path.join(DATA_DIR, "session-secret");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* first start */
  }
  const fresh = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  console.log(`AppForge-Hub: APPFORGE_SECRET is missing or a placeholder; generated a private one in ${file}`);
  return fresh;
}

const SECRET = loadSecret();
const COOKIE_NAME = "appforge_session";

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
}

export function hasAnyUser(): boolean {
  const row = db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
  return row.c > 0;
}

export async function authRoutes(app: FastifyInstance) {
  app.get("/api/auth/status", async () => {
    return { setupRequired: !hasAnyUser() };
  });

  app.post<{ Body: { username: string; password: string } }>("/api/auth/setup", async (req, reply) => {
    if (hasAnyUser()) return reply.code(400).send({ error: "Already set up" });
    const { username, password } = req.body || ({} as any);
    if (!username || !password || password.length < 8) {
      return reply.code(400).send({ error: "Username and an 8+ character password are required" });
    }
    const hash = bcrypt.hashSync(password, 10);
    db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(username, hash);
    setSessionCookie(reply, username);
    return { ok: true };
  });

  app.post<{ Body: { username: string; password: string } }>("/api/auth/login", async (req, reply) => {
    const { username, password } = req.body || ({} as any);
    const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
    if (!row || !bcrypt.compareSync(password || "", row.password_hash)) {
      return reply.code(401).send({ error: "Invalid username or password" });
    }
    setSessionCookie(reply, row.username);
    return { ok: true };
  });

  app.post("/api/auth/logout", async (_req, reply) => {
    reply.clearCookie(COOKIE_NAME, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const user = getSessionUser(req);
    if (!user) return reply.code(401).send({ error: "Not authenticated" });
    return { username: user };
  });
}

function setSessionCookie(reply: any, username: string) {
  const token = jwt.sign({ sub: username }, SECRET, { expiresIn: "30d" });
  reply.setCookie(COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure: "auto" as any,
    maxAge: 60 * 60 * 24 * 30,
  });
}

export function getSessionUser(req: any): string | null {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return null;
  try {
    const payload = jwt.verify(token, SECRET) as { sub: string };
    // The token must belong to an account that still exists.
    const row = db.prepare("SELECT 1 AS ok FROM users WHERE username = ?").get(payload.sub);
    return row ? payload.sub : null;
  } catch {
    return null;
  }
}

export function requireSession(req: any, reply: any, done: (err?: Error) => void) {
  if (!getSessionUser(req)) {
    reply.code(401).send({ error: "Not authenticated" });
    return;
  }
  done();
}
