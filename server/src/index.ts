import path from "node:path";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import staticPlugin from "@fastify/static";
import Fastify, { type FastifyRequest } from "fastify";
import { corsOrigins, ensureSetupCode, info, proxies, seedFirstAccount, sessionUser } from "./auth/signin.js";
import { authRoutes } from "./routes/auth.js";
import { isPreviewPreflight, previewRoutes, sendPreflight, withoutTicket } from "./routes/preview.js";
import { projectRoutes } from "./routes/projects.js";
import { settingsRoutes } from "./routes/settings.js";
import { stopAll } from "./runtime/runner.js";
import { loadKey } from "./auth/secondStep.js";
import { warmUp } from "./auth/sso.js";

const PORT = Number(process.env.PORT || 8000);
const PUBLIC_PATHS = new Set([
  "/api/auth/status",
  "/api/auth/setup",
  "/api/auth/login",
  "/api/auth/login/code",
  "/api/auth/logout",
  "/api/auth/oidc/start",
  "/api/auth/oidc/callback",
]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// AoN Sign-In: a new install gets the AUTH_USERNAME account with no password, and the log shows its setup code.
seedFirstAccount();
ensureSetupCode();
loadKey(); // the key file for authenticator secrets (S-2FA-2), made at the first start
await warmUp();

const app = Fastify({
  logger: {
    serializers: {
      // Fastify's own fields; a preview ticket in the address never reaches the log.
      req: (r) => ({ method: r.method, url: withoutTicket(r.url), host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort }),
    },
  },
});

// Before the CORS plugin, which would answer a preview's preflight itself when CORS_ORIGINS is set.
app.addHook("onRequest", async (req, reply) => {
  if (isPreviewPreflight(req)) return sendPreflight(req, reply);
});

// Same-origin only: the web UI is served by this server. Set CORS_ORIGINS (comma separated; the older APPFORGE_CORS_ORIGIN
// is still read when it is empty) to allow others.
await app.register(cors, { origin: corsOrigins.length ? corsOrigins : false, credentials: true });
await app.register(cookie);

// AoN Sign-In S-CSRF-6: pages that post send Referrer-Policy: same-origin, never no-referrer (a browser on a
// plain-HTTP LAN address sends no Sec-Fetch-Site, so the write check relies on a real Origin).
app.addHook("onSend", async (_req, reply, payload) => {
  if (!reply.hasHeader("referrer-policy")) reply.header("referrer-policy", "same-origin");
  return payload;
});

/**
 * The guarded part of the hub a request belongs to, "" for the public web UI and for /preview-app/, where the
 * ticket in the address is the key (routes/preview.ts). The route the router matched decides,
 * not the raw URL: the router decodes the path (/%61pi/ is /api/) and accepts a full URL as the request target, so a
 * check on req.url alone can be walked around. The raw URL only adds requests that match no route.
 */
function area(req: FastifyRequest): "/api/" | "/preview/" | "" {
  for (const prefix of ["/api/", "/preview/"] as const) {
    if (req.routeOptions.url?.startsWith(prefix) || req.url.startsWith(prefix)) return prefix;
  }
  return "";
}

// Guarded routes answer only under their plain address.
app.addHook("onRequest", async (req, reply) => {
  const prefix = area(req);
  if (prefix && !req.url.startsWith(prefix)) return reply.code(404).send({ error: "Not found" });
});

// The admin API is for the admin UI only: a request that comes from another site is refused. Preview pages have an
// opaque origin (routes/preview.ts), so they count as another site and send no cookies. The Referer check is only a
// second line: a page chooses its own Referer, so it never keeps out code that runs on this origin.
app.addHook("onRequest", async (req, reply) => {
  if (area(req) !== "/api/") return;
  const referer = String(req.headers.referer ?? "");
  const origin = String(req.headers.origin ?? "");
  let fromPreview = false;
  try {
    fromPreview = !!referer && /^\/preview(-app)?\//.test(new URL(referer).pathname);
  } catch {
    /* bad referer: ignore */
  }
  // AoN Sign-In S-CSRF-1 for every method: Origin must match Host, X-Forwarded-Host from a trusted proxy, or
  // CORS_ORIGINS. "null" is refused here (the hub's own pages send a real Origin).
  const foreignOrigin = !!origin && !proxies.checkOrigin({ ...info(req), method: "POST" }, corsOrigins);
  if (fromPreview || foreignOrigin) {
    return reply.code(403).send({ error: "Not allowed from this page" });
  }
});

// AoN Sign-In S-CSRF-1, 2, 4, 6: every write to the API, sign-in included. Same-origin browser
// requests pass on Origin / Sec-Fetch-Site; scripts that send neither must send JSON or X-AoN-Request: 1.
app.addHook("onRequest", async (req, reply) => {
  if (!area(req) || SAFE_METHODS.has(req.method)) return;
  if (!proxies.checkWrite(info(req), corsOrigins)) {
    return reply.code(403).send({ error: "Cross-origin request refused" });
  }
});

app.addHook("onRequest", async (req, reply) => {
  if (!area(req) || PUBLIC_PATHS.has(req.routeOptions.url ?? "")) return;
  if (!sessionUser(req)) {
    return reply.code(401).send({ error: "Not authenticated" });
  }
});

await app.register(authRoutes);
await app.register(settingsRoutes);
await app.register(projectRoutes);
await app.register(previewRoutes);

const webDist = path.resolve(process.env.APPFORGE_WEB_DIST || "../web/dist");
await app.register(staticPlugin, { root: webDist, wildcard: false });
app.setNotFoundHandler((req, reply) => {
  if (/^\/(api|preview|preview-app)\//.test(req.url)) {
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
