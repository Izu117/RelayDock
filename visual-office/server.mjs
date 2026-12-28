import { createReadStream, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifiedRoot, verifyGitRoot } from "./cli-bridge.mjs";
import { sessionWatch } from "./session-watch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const loopback = "127.0.0.1";
const mime = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".json": "application/json", ".woff2": "font/woff2",
};
const protectedName = /^(?:node_modules$|(?:office-(?:agents|projects|apps)|relaydock-(?:schedules|schedule-state))\.json(?:[. ]|$))|\.tmp$/i;

function forbidden(path) {
  return /[\\:%?#\x00-\x1f]/.test(path) || path.split("/").some((part) =>
    part.startsWith(".") || /[. ]$/.test(part) || protectedName.test(part));
}

function fail(res, status) {
  res.writeHead(status);
  res.end();
}

function serveFile(req, res, dist, name, fallback) {
  let file, info;
  try {
    file = realpathSync.native(resolve(dist, name));
    const local = relative(dist, file);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep) ||
        forbidden(local.split(sep).join("/"))) return fail(res, 403);
    info = statSync(file);
    // Fail closed on hard links, including alternate names for private registries.
    if (info.isFile() && info.nlink > 1) return fail(res, 403);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) return fail(res, 403);
  }
  if (!info?.isFile()) {
    if (fallback) return serveFile(req, res, dist, "index.html", false);
    return fail(res, 404);
  }
  res.setHeader("Content-Type", mime[extname(file).toLowerCase()] ?? "application/octet-stream");
  res.setHeader("Content-Length", info.size);
  if (req.method === "HEAD") return res.end();
  const stream = createReadStream(file);
  res.once("close", () => stream.destroy());
  stream.on("error", () => res.destroy()).pipe(res);
}

// Resolves to a listening Node server. Port zero is assigned before configuring Host checks.
export async function createStandaloneServer({
  rootDir = here, distDir = resolve(rootDir, "dist"), host = loopback,
  port = process.env.RELAYDOCK_PORT ?? 4173, watchOptions = {},
} = {}) {
  if (host !== loopback) throw new Error("Only loopback host 127.0.0.1 is allowed");
  if (!/^\d+$/.test(String(port)) || Number(port) > 65535) throw new Error("Invalid port");
  if (!lstatSync(distDir).isDirectory()) throw new Error("dist must be a directory, not a link");
  const dist = realpathSync.native(distDir);
  const runner = new URL("./background-runner.mjs", import.meta.url);
  const plugins = [];
  if (process.env.RELAYDOCK_ENABLE_DEV_RUNNER === "1" && existsSync(runner)) {
    const { backgroundRunner } = await import(runner.href);
    plugins.push(backgroundRunner(verifiedRoot, verifyGitRoot));
  }
  const routes = new Map();
  let authority;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Inspect the raw target before URL parsing can collapse traversal segments.
    const raw = req.url.split("?", 1)[0];
    let path;
    try { path = decodeURIComponent(raw); } catch { return fail(res, 403); }
    if (!path.startsWith("/") || path.startsWith("//") || /%2e/i.test(raw) || forbidden(path) ||
        req.headers.host !== authority) return fail(res, 403);
    for (const [prefix, handler] of routes) {
      if (raw !== prefix && !raw.startsWith(prefix + "/")) continue;
      // Connect strips the mount prefix but preserves the query and trailing path.
      const tail = req.url.slice(prefix.length);
      req.url = tail.startsWith("/") ? tail : "/" + tail;
      try { return await handler(req, res); }
      catch { return res.headersSent ? res.destroy() : fail(res, 500); }
    }
    if (/^\/(?:api|__izu)(?:\/|$)/i.test(path)) return fail(res, 404);
    if (!["GET", "HEAD"].includes(req.method)) return fail(res, 405);
    const html = req.headers.accept?.includes("text/html") || req.headers["sec-fetch-mode"] === "navigate";
    serveFile(req, res, dist, path.slice(1) || "index.html", html && !extname(path));
  });
  // Node waits for active responses before emitting close. SSE would otherwise wait forever.
  const close = server.close.bind(server);
  server.close = (callback) => {
    close(callback);
    server.closeAllConnections();
    return server;
  };
  await new Promise((ready, reject) => {
    server.once("error", reject);
    server.listen(Number(port), host, () => {
      server.off("error", reject);
      ready();
    });
  });
  try {
    authority = host + ":" + server.address().port;
    plugins.push(sessionWatch({ ...watchOptions, allowedHost: authority }));
    const context = { httpServer: server, middlewares: { use: (prefix, handler) => routes.set(prefix, handler) } };
    for (const plugin of plugins) plugin.configureServer(context);
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}

function entryPath(path) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

if (process.argv[1] && entryPath(process.argv[1]) === entryPath(fileURLToPath(import.meta.url))) {
  const options = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const flag = process.argv[i];
    if (!["--port", "--host"].includes(flag) || !process.argv[i + 1] || flag.slice(2) in options) {
      throw new Error("Usage: node server.mjs [--port <n>] [--host 127.0.0.1]");
    }
    options[flag.slice(2)] = process.argv[i + 1];
  }
  const server = await createStandaloneServer(options);
  console.log("RelayDock standalone server listening on http://127.0.0.1:" + server.address().port);
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
}
