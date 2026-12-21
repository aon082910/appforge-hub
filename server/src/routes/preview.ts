import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { openTicket, ticketFor } from "../auth/previewTicket.js";
import { clientOf, isHttps, sessionUser, signin } from "../auth/signin.js";
import { appCookieName, getRunningPort } from "../runtime/runner.js";

// Generated apps are AI-written code, so their pages must not run on the hub's own origin: there they can call the
// admin API with the signed-in user's session, whatever a Referer check says (a page can hide or change its Referer,
// or use parent.fetch). They share the hub's only port, so the split is made with a sandbox:
//
//   /preview/<id>/...               needs the hub session; redirects to the address below
//   /preview-app/<id>/<ticket>/...  the app. Every answer carries "CSP: sandbox" without allow-same-origin, so the
//                                   browser gives the page an opaque origin, in the hub's frame and in its own tab
//
// An opaque origin sends no SameSite cookies and "Origin: null". So the ticket in the address stands in for the hub
// session, the app's own session cookie is kept on the hub (auth/previewTicket.ts), and this proxy answers the CORS
// checks the browser now makes for the app's own fetches. Never add allow-same-origin: it undoes all of this.
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";

const APP_PREFIX = "/preview-app/";
/**
 * The only headers of an app's answer that go on to the browser. A browser applies some others to the whole origin of
 * the address, the hub's, whatever the sandbox says: Set-Cookie, Clear-Site-Data, Strict-Transport-Security, NEL and
 * Reporting-Endpoints (reports would send other apps' tickets away), and new ones keep coming. So this is a list of
 * what may pass, not of what may not.
 */
const PASS =
  /^(content-.+|x-.+|date|connection|keep-alive|transfer-encoding|cache-control|expires|etag|last-modified|age|vary|location|refresh|link|accept-ranges|allow|retry-after)$/;

const STORAGE_JS = "/preview-storage.js";

/** localStorage and sessionStorage throw in an opaque origin. This stand-in keeps such apps working until a reload. */
const STORAGE_SHIM = `(() => {
  const make = () => {
    const m = new Map();
    const api = {
      getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
      setItem: (k, v) => void m.set(String(k), String(v)),
      removeItem: (k) => void m.delete(String(k)),
      clear: () => m.clear(),
      key: (i) => [...m.keys()][i] ?? null,
    };
    return new Proxy(api, {
      get: (t, k) => (k === "length" ? m.size : k in t ? t[k] : m.get(k)),
      set: (t, k, v) => (m.set(String(k), String(v)), true),
      has: (t, k) => k in t || m.has(k),
      deleteProperty: (t, k) => (m.delete(k), true),
      ownKeys: () => [...m.keys()],
      getOwnPropertyDescriptor: (t, k) =>
        m.has(k) ? { value: m.get(k), writable: true, enumerable: true, configurable: true } : undefined,
    });
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try { window[name]; } catch { Object.defineProperty(window, name, { value: make(), configurable: true }); }
  }
  try { document.cookie; } catch { Object.defineProperty(document, "cookie", { get: () => "", set() {}, configurable: true }); }
})();
`;

/** Puts the storage stand-in in front of the page's own scripts. After the doctype, or the page goes to quirks mode. */
function withStorage(chunk: Buffer): Buffer {
  const html = chunk.toString("latin1"); // one character per byte, so any charset survives
  const at = /^(?:\xef\xbb\xbf)?\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype[^>]*>)?/i.exec(html)![0].length;
  return Buffer.from(`${html.slice(0, at)}<script src="${STORAGE_JS}"></script>${html.slice(at)}`, "latin1");
}

/** The address without its ticket (43 characters, like every token), for the log. Also in an address written another way. */
export function withoutTicket(url: string): string {
  return url.replace(/\/[A-Za-z0-9_-]{43}(?=[/?#]|$)/g, "/...");
}

/** What the app set its session cookie to: a value, "" when it removed it, undefined when it did not touch it. */
function appSessionFrom(setCookie: string[] | undefined, name: string): string | undefined {
  let value: string | undefined;
  for (const line of setCookie ?? []) {
    const [pair, ...attrs] = line.split(";").map((a) => a.trim());
    const eq = pair.indexOf("=");
    if (eq <= 0 || pair.slice(0, eq).trim() !== name) continue;
    const maxAge = attrs.find((a) => /^max-age=/i.test(a))?.slice(8);
    const expires = attrs.find((a) => /^expires=/i.test(a))?.slice(8);
    const gone = maxAge !== undefined ? Number(maxAge) <= 0 : expires !== undefined && Date.parse(expires) <= Date.now();
    value = gone ? "" : pair.slice(eq + 1).trim();
  }
  return value;
}

/** Lets the sandboxed page read this answer. Only an opaque origin gets it; the ticket is what protects the app. */
function corsFor(origin: string | undefined, out: OutgoingHttpHeaders): OutgoingHttpHeaders {
  const vary = [out.vary, "Origin"].filter(Boolean).join(", "); // a cached answer without CORS must not serve a fetch
  if (origin !== "null") return { vary };
  return {
    vary,
    "access-control-allow-origin": "null",
    "access-control-allow-credentials": "true", // for apps that fetch with credentials: "include"
    "access-control-expose-headers": Object.keys(out).join(", "),
  };
}

/** The question a browser asks before a preview page's JSON POST, PUT or DELETE. */
export function isPreviewPreflight(req: FastifyRequest): boolean {
  return (
    req.method === "OPTIONS" &&
    req.url.startsWith(APP_PREFIX) &&
    req.headers.origin === "null" &&
    !!req.headers["access-control-request-method"]
  );
}

export function sendPreflight(req: FastifyRequest, reply: FastifyReply) {
  return reply
    .code(204)
    .headers({
      "access-control-allow-origin": "null",
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": String(req.headers["access-control-request-method"]),
      "access-control-allow-headers": String(req.headers["access-control-request-headers"] ?? ""),
      "access-control-max-age": "600",
    })
    .send();
}

/** The request headers the app gets. It never sees the hub's session or the ticket. */
function headersForApp(req: FastifyRequest, cookie: string): IncomingHttpHeaders {
  const headers = { ...req.headers };
  // The app keeps the hub's Host, so its own Origin check (AoN Sign-In S-CSRF-1) matches the Origin set below.
  delete headers.cookie;
  delete headers.authorization;
  delete headers.referer; // has the ticket in it
  delete headers["accept-encoding"]; // plain HTML, so the storage stand-in can be added
  if (cookie) headers.cookie = cookie;
  // "null" plus a valid ticket is the app's own page. Any other Origin goes on as it is, and the app refuses it.
  if (headers.origin === "null") {
    headers.origin = `${isHttps(req) ? "https" : "http"}://${req.headers.host}`;
    headers["sec-fetch-site"] = "same-origin";
  }
  // S-NET-4 for the app: the app's peer is always this hub (127.0.0.1). The hub decides what is local and
  // passes it on: no forwarding header when the request is local to the hub, X-Forwarded-For with the
  // client address otherwise. The app trusts no proxy, so any forwarding header makes the request not local.
  for (const h of [...signin.FORWARDING_HEADERS, "x-forwarded-host", "x-forwarded-proto"]) delete headers[h];
  const { client, local } = clientOf(req);
  if (!local) headers["x-forwarded-for"] = client;
  return headers;
}

/**
 * Reverse proxy so a running generated app is reachable through this
 * container's single exposed port.
 *
 * Registered as its own encapsulated plugin so the raw-buffer content type
 * parser below only applies here, not to the JSON API routes.
 */
export async function previewRoutes(app: FastifyInstance) {
  // Every body, JSON included, goes to the app as the raw bytes. Without removing the built-in parsers, a JSON
  // body arrived here as an object and was never sent on, so the app waited for it (every JSON POST hung).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get(STORAGE_JS, async (_req, reply) =>
    reply.type("text/javascript; charset=utf-8").header("cache-control", "max-age=3600").send(STORAGE_SHIM)
  );

  // The address the hub's own pages and bookmarks use. index.ts checked the session and the plain address.
  // For every method, so the guards in index.ts see all of them.
  app.all<{ Params: { id: string } }>("/preview/:id/*", async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD") return reply.code(404).send({ error: "Not found" });
    const { id } = req.params;
    const user = sessionUser(req);
    if (!user) return reply.code(401).send({ error: "Not authenticated" });
    if (!getRunningPort(id)) return reply.code(404).send({ error: "App is not running" });
    const rest = req.url.split("/").slice(3).join("/");
    return reply
      .header("cache-control", "no-store")
      .redirect(`${APP_PREFIX}${encodeURIComponent(id)}/${ticketFor(id, user.tokenHash)}/${rest}`);
  });

  app.all<{ Params: { id: string; ticket: string } }>("/preview-app/:id/:ticket/*", async (req, reply) => {
    if (!req.url.startsWith(APP_PREFIX)) return reply.code(404).send({ error: "Not found" });
    const { id } = req.params;
    const rest = req.url.split("/").slice(4).join("/"); // as the browser sent it, query included
    const ticket = openTicket(req.params.ticket, id);
    if (!ticket) {
      // An old address opened again (a bookmark, or the hub restarted): the entry address checks the hub session.
      if (req.method === "GET" && String(req.headers.accept ?? "").includes("text/html")) {
        return reply.header("cache-control", "no-store").redirect(`/preview/${encodeURIComponent(id)}/${rest}`);
      }
      return reply.code(404).send({ error: "This preview address has ended. Open the app from AppForge Hub again." });
    }
    const port = getRunningPort(id);
    if (!port) return reply.code(404).send({ error: "App is not running" });

    const cookieName = appCookieName(id);
    const headers = headersForApp(req, ticket.appSession && `${cookieName}=${ticket.appSession}`);

    await new Promise<void>((resolve) => {
      const proxyReq = http.request(
        { host: "127.0.0.1", port, path: "/" + rest, method: req.method, headers },
        (proxyRes) => {
          const out: OutgoingHttpHeaders = Object.fromEntries(Object.entries(proxyRes.headers).filter(([h]) => PASS.test(h)));
          // No cookie of a generated app ever reaches the browser; its own session cookie stays on the hub.
          ticket.appSession = appSessionFrom(proxyRes.headers["set-cookie"], cookieName) ?? ticket.appSession;
          const own = out["content-security-policy"];
          out["content-security-policy"] = own ? `${own}, ${SANDBOX}` : SANDBOX; // both count
          out["x-content-type-options"] = "nosniff";
          out["referrer-policy"] = "no-referrer"; // the address holds the ticket: links to other sites must not send it
          Object.assign(out, corsFor(req.headers.origin, out));

          const html =
            req.method === "GET" &&
            proxyRes.statusCode !== 206 &&
            /^text\/html\b/i.test(proxyRes.headers["content-type"] ?? "") &&
            !proxyRes.headers["content-encoding"];
          if (html) {
            delete out["content-length"];
            reply.raw.writeHead(proxyRes.statusCode || 502, out);
            proxyRes.once("data", (first: Buffer) => {
              reply.raw.write(withStorage(first));
              proxyRes.pipe(reply.raw);
            });
            proxyRes.on("end", () => reply.raw.end());
          } else {
            reply.raw.writeHead(proxyRes.statusCode || 502, out);
            proxyRes.pipe(reply.raw);
          }
          proxyRes.on("end", resolve);
        }
      );
      proxyReq.on("error", () => {
        if (!reply.raw.headersSent) reply.raw.writeHead(502, corsFor(req.headers.origin, {}));
        reply.raw.end("Preview app is not responding");
        resolve();
      });
      const body = req.body as Buffer | undefined;
      if (body && body.length) proxyReq.write(body);
      proxyReq.end();
    });
  });
}
