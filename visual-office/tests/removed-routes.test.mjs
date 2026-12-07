import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let vite;
try { vite = await import("vite"); } catch { /* the source tree has no node_modules; the staged lab copy does */ }

// Real Vite middleware stack with the project's own vite.config.mjs, exposed on an ephemeral loopback port.
test("Vite blocks the registry, retired routes answer 404 and the runner route stays registered", { skip: !vite && "vite is not installed here; run from the staged lab copy" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "izu-static-"));
  t.after(() => rmSync(root, { recursive: true }));
  const registry = join(root, "office-agents.json");
  writeFileSync(registry, '{"fixture":"synthetic"}');
  writeFileSync(join(root, "public-fixture.json"), "{}");
  const dev = await vite.createServer({ root, configFile: fileURLToPath(new URL("../vite.config.mjs", import.meta.url)),
    configLoader: "native", appType: "custom", logLevel: "silent", server: { middlewareMode: true } });
  const http = createHttpServer(dev.middlewares);
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address();
  const call = (method, path) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { origin: "http://127.0.0.1:4173", "x-izu-cli": "1" } },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
  try {
    assert.equal(await call("GET", "/public-fixture.json"), 200, "static serving is enabled");
    const absolute = registry.replace(/\\/g, "/");
    const encoded = absolute.split("/").map(encodeURIComponent).join("/").replace(/%3A/i, ":");
    for (const path of ["/office-agents.json", "/OFFICE-AGENTS.JSON?v=1", "/nested/%2e%2e/office-agents%2Ejson?raw",
      "/%6fffice-agents.json", "/@fs/" + encoded + "?import", "/office-agents.json::$DATA",
      "/office-agents.json%3A%3A%24DATA?raw", "/office-agents.json%ZZ"]) {
      assert.equal(await call("GET", path), 403, path);
      assert.equal(await call("HEAD", path), 403, path);
    }
    for (const path of ["/__izu/cli/open?project=alpha&client=claude", "/__izu/cli/status?project=alpha&client=codex",
      "/__izu/ds/run", "/__izu/ds/cancel"]) {
      assert.equal(await call("POST", path), 404, "POST " + path);
      assert.equal(await call("GET", path), 404, "GET " + path);
    }
    // Same listener, wrong Host header for the runner guard: the route exists and refuses (403), it is not a 404.
    assert.equal(await call("POST", "/__izu/runner/smoke"), 403);
  } finally {
    http.close();
    await dev.close();
  }
});
