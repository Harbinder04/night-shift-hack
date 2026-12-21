import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SafeDirectory } from "../tools/safe-directory.js";
import type { SessionKind } from "./contract.js";
import { id, oneOf } from "./evidence.js";
import type { DashboardStore } from "./store.js";

const states = ["clean", "race", "failed", "missed", "queued", "running", "interrupted", "unknown"] as const;
const mime: Readonly<Record<string, string>> = Object.freeze({ html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", svg: "image/svg+xml", woff2: "font/woff2" });
const security = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

export function createDashboardServer(store: DashboardStore, publicDir: string) {
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    const head = req.method === "HEAD";
    function send(status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) {
      res.writeHead(status, { ...security, ...extra, "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
      res.end(head ? undefined : body);
    }
    const json = (status: number, value: unknown) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
    const error = (status: number, message: string) => json(status, { error: message });
    const address = server.address();
    if (!address || typeof address === "string" || !localRequest(req, address.port)) return error(403, "Local same-origin requests only.");
    if (req.method !== "GET" && !head) {
      res.setHeader("Allow", "GET, HEAD");
      return error(405, "Read-only endpoint.");
    }
    const [path = "", query = ""] = (req.url ?? "").split(/\?(.*)/s, 2);
    if (path.length > 256 || query.length > 1500 || !/^\/[\w./-]*$/.test(path) || path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) {
      return error(400, "Invalid request target.");
    }
    try {
      if (path === "/api/sessions" && !query) return json(200, { sessions: store.sessions() });
      if (path.startsWith("/api/")) {
        const route = path.split("/");
        const kind = oneOf(route[3], ["overnight", "standalone"] as const);
        const runId = id(route[4]);
        if (route[2] !== "sessions" || !kind || !runId) return error(404, "Dashboard endpoint not found.");
        if (route.length === 7 && route[5] === "reports" && !query) {
          const format = oneOf(route[6], ["json", "markdown"] as const);
          if (!format) return error(404, "Report not found.");
          const content = store.download(kind, runId, format);
          if (!content) return error(404, "Report is not published or could not be safely opened.");
          return send(200, format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8", content,
            { "Content-Disposition": `attachment; filename="night-shift-${runId}.${format === "json" ? "json" : "md"}"` });
        }
        const data = endpoint(store, kind, runId, route.slice(5), query);
        return data === invalid ? error(400, "Invalid timeline filter.") : data !== null ? json(200, data) : error(404, "Dashboard evidence not found.");
      }
      const asset = staticFile(publicDir, path);
      if (asset) return send(200, asset.type, asset.contents);
      return error(404, path === "/" ? "Dashboard UI not built. Run npm run dashboard:build." : "Not found.");
    } catch {
      return error(503, "Dashboard evidence is temporarily unavailable. Retry shortly.");
    }
  });
  return server;
}

function localRequest(req: IncomingMessage, port: number) {
  const host = req.headers.host;
  if (req.socket.remoteAddress !== "127.0.0.1" || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return false;
  return (req.headers.origin === undefined || req.headers.origin === `http://${host}`) &&
    (req.headers["sec-fetch-site"] === undefined || req.headers["sec-fetch-site"] === "same-origin" || req.headers["sec-fetch-site"] === "none");
}

const invalid = Symbol("invalid filter");
function endpoint(store: DashboardStore, kind: SessionKind, runId: string, parts: string[], query: string) {
  if (!parts.length && !query) return store.detail(kind, runId);
  if (parts[0] !== "checks") return null;
  if (parts.length === 2 && !query && /^[a-f\d-]{36}$|^[a-f\d]{64}$|^missed-[1-9]\d{0,15}$/.test(parts[1] ?? "")) return store.check(kind, runId, parts[1]!);
  if (parts.length !== 1) return null;
  const params = new URLSearchParams(query);
  for (const key of params.keys()) if (!["state", "target", "offset", "limit"].includes(key) || params.getAll(key).length !== 1) return invalid;
  const state = params.get("state");
  const target = params.get("target");
  const offset = params.get("offset") ?? "0";
  const limit = params.get("limit") ?? "25";
  if ((state && !oneOf(state, states)) || (target && (target.length > 512 || /[\x00-\x1f\x7f]/.test(target))) ||
    !/^\d{1,5}$/.test(offset) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return invalid;
  return store.checks(kind, runId, { ...(state ? { state } : {}), ...(target ? { target } : {}), offset: Number(offset), limit: Number(limit) });
}

function staticFile(publicDir: string, path: string) {
  const asset = /^\/assets\/([\w-]+\.(js|css|svg|woff2))$/.exec(path);
  const icon = path === "/favicon.svg" || path === "/night-shift.svg";
  if (!asset && path !== "/" && !icon) return null;
  try {
    const dir = SafeDirectory.open(publicDir);
    try {
      if (!asset) return { contents: dir.read(icon ? path.slice(1) : "index.html", 128 * 1024), type: mime[icon ? "svg" : "html"]! };
      const assets = dir.child("assets");
      try { return { contents: assets.read(asset[1]!, 4 * 1024 * 1024), type: mime[asset[2]!]! }; }
      finally { assets.close(); }
    } finally { dir.close(); }
  } catch { return null; }
}
