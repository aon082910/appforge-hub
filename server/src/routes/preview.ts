import http from "node:http";
import type { FastifyInstance } from "fastify";
import { clientOf, isHttps, signin } from "../auth/signin.js";
import { appCookieName, getRunningPort } from "../runtime/runner.js";

/** Keeps only the app's own session cookie from a Cookie header ("" when it is not there). */
function appCookieOnly(header: string | undefined, name: string): string {
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return `${name}=${part.slice(i + 1).trim()}`;
  }
  return "";
}

/**
 * Lets through only Set-Cookie lines for the app's own session cookie, scoped to the app's preview path,
 * with Secure when the hub itself was reached over HTTPS.
 */
function appSetCookies(value: string | string[] | undefined, name: string, id: string, secure: boolean): string[] {
  const lines = Array.isArray(value) ? value : value ? [value] : [];
  const out: string[] = [];
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq <= 0 || line.slice(0, eq).trim() !== name) continue;
    const attrs = line
      .split(";")
      .map((a) => a.trim())
      .filter((a, i) => i === 0 || !/^(path|domain|secure)(=|$)/i.test(a));
    attrs.push(`Path=/preview/${id}/`);
    if (secure) attrs.push("Secure");
    out.push(attrs.join("; "));
  }
  return out;
}

/**
 * Reverse proxy so a running generated app is reachable through this
 * container's single exposed port at /preview/<id>/...
 *
 * Registered as its own encapsulated plugin so the raw-buffer content type
 * parser below only applies here, not to the JSON API routes.
 */
export async function previewRoutes(app: FastifyInstance) {
  // Every body, JSON included, goes to the app as the raw bytes. Without removing the built-in parsers, a JSON
  // body arrived here as an object and was never sent on, so the app waited for it (every JSON POST hung).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.all("/preview/:id/*", async (req, reply) => {
    const port = getRunningPort((req.params as any).id);
    if (!port) return reply.code(404).send({ error: "App is not running" });
    const subPath = "/" + ((req.params as any)["*"] || "");

    const id = (req.params as any).id as string;
    const cookieName = appCookieName(id);
    const headers = { ...req.headers };
    // The app keeps the hub's Host, so its own Origin check (AoN Sign-In S-CSRF-1) matches the browser's Origin.
    // The generated app never sees the admin's login cookie or credentials, only its own session cookie.
    delete headers.cookie;
    delete headers.authorization;
    const own = appCookieOnly(req.headers.cookie, cookieName);
    if (own) headers.cookie = own;
    // S-NET-4 for the app: the app's peer is always this hub (127.0.0.1). The hub decides what is local and
    // passes it on: no forwarding header when the request is local to the hub, X-Forwarded-For with the
    // client address otherwise. The app trusts no proxy, so any forwarding header makes the request not local.
    for (const h of [...signin.FORWARDING_HEADERS, "x-forwarded-host", "x-forwarded-proto"]) delete headers[h];
    const { client, local } = clientOf(req);
    if (!local) headers["x-forwarded-for"] = client;
    const secure = isHttps(req);

    await new Promise<void>((resolve) => {
      const proxyReq = http.request(
        { host: "127.0.0.1", port, path: subPath, method: req.method, headers },
        (proxyRes) => {
          const out = { ...proxyRes.headers };
          // A generated app must not be able to set cookies on the admin origin, except its own session cookie.
          const cookies = appSetCookies(proxyRes.headers["set-cookie"], cookieName, id, secure);
          delete out["set-cookie"];
          if (cookies.length) out["set-cookie"] = cookies;
          out["x-content-type-options"] = "nosniff";
          out["referrer-policy"] = "unsafe-url"; // lets the admin API recognise requests that came from a preview page
          reply.raw.writeHead(proxyRes.statusCode || 502, out);
          proxyRes.pipe(reply.raw);
          proxyRes.on("end", resolve);
        }
      );
      proxyReq.on("error", () => {
        reply.raw.writeHead(502);
        reply.raw.end("Preview app is not responding");
        resolve();
      });
      const body = req.body as Buffer | undefined;
      if (body && body.length) proxyReq.write(body);
      proxyReq.end();
    });
  });
}
