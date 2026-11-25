import path from "node:path";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import staticPlugin from "@fastify/static";
import Fastify from "fastify";
import { authRoutes, getSessionUser } from "./routes/auth.js";
import { previewRoutes } from "./routes/preview.js";
import { projectRoutes } from "./routes/projects.js";
import { settingsRoutes } from "./routes/settings.js";
import { stopAll } from "./runtime/runner.js";

const PORT = Number(process.env.PORT || 8000);
const PUBLIC_PATHS = new Set([
  "/api/auth/status",
  "/api/auth/setup",
  "/api/auth/login",
]);

const app = Fastify({ logger: true });

// Same-origin only: the web UI is served by this server. Set APPFORGE_CORS_ORIGIN (comma separated) to allow others.
const corsOrigins = (process.env.APPFORGE_CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
await app.register(cors, { origin: corsOrigins.length ? corsOrigins : false, credentials: true });
await app.register(cookie);

// The admin API is for the admin UI only. Generated apps run on this same origin under /preview/, so a request to
// /api/ that comes from a preview page, or from another site, is refused.
app.addHook("onRequest", async (req, reply) => {
  if (!req.url.startsWith("/api/")) return;
  const referer = String(req.headers.referer ?? "");
  const origin = String(req.headers.origin ?? "");
  let fromPreview = false;
  try {
    fromPreview = !!referer && new URL(referer).pathname.startsWith("/preview/");
  } catch {
    /* bad referer: ignore */
  }
  let foreignOrigin = false;
  if (origin) {
    try {
      foreignOrigin = new URL(origin).host !== req.headers.host && !corsOrigins.includes(origin);
    } catch {
      foreignOrigin = true;
    }
  }
  if (fromPreview || foreignOrigin) {
    return reply.code(403).send({ error: "Not allowed from this page" });
  }
});

app.addHook("onRequest", async (req, reply) => {
  const guarded = req.url.startsWith("/api/") || req.url.startsWith("/preview/");
  if (!guarded || PUBLIC_PATHS.has(req.url.split("?")[0])) return;
  if (!getSessionUser(req)) {
    reply.code(401).send({ error: "Not authenticated" });
  }
});

await app.register(authRoutes);
await app.register(settingsRoutes);
await app.register(projectRoutes);
await app.register(previewRoutes);

const webDist = path.resolve(process.env.APPFORGE_WEB_DIST || "../web/dist");
await app.register(staticPlugin, { root: webDist, wildcard: false });
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith("/api/") || req.url.startsWith("/preview/")) {
    reply.code(404).send({ error: "Not found" });
    return;
  }
  reply.type("text/html").sendFile("index.html");
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopAll();
    process.exit(0);
  });
}

app.listen({ port: PORT, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
