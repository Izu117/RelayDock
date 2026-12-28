import assert from "node:assert/strict";
import { once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStandaloneServer } from "../server.mjs";

test("rejects non-loopback binding and invalid ports", async () => {
  await assert.rejects(createStandaloneServer({ host: "0.0.0.0", port: 0 }), /loopback/);
  await assert.rejects(createStandaloneServer({ port: "4173xyz" }), /Invalid port/);
});

async function fixture(t) {
  const rootDir = mkdtempSync(join(tmpdir(), "relaydock-server-"));
  const distDir = join(rootDir, "dist");
  mkdirSync(distDir);
  let closed = false;
  let server;
  t.after(async () => {
    if (server?.listening) await stop();
    rmSync(rootDir, { recursive: true, force: true });
  });
  for (const [name, body] of Object.entries({
    "index.html": "<main>RelayDock</main>", "app.js": "void 0", "app.css": "main{}",
  })) writeFileSync(join(distDir, name), body);
  server = await createStandaloneServer({ rootDir, distDir, port: 0,
    watchOptions: { roots: new Map(), listWorktrees: () => [], processSensor: { close() { closed = true; } } },
  });
  const { address, port } = server.address();
  assert.equal(address, "127.0.0.1");
  assert.ok(port > 0);
  // http.get preserves raw traversal segments that fetch would normalize away.
  const open = (path, headers) => new Promise((resolve, reject) => {
    get({ host: address, port, path, headers, agent: false }, resolve).on("error", reject);
  });
  async function call(path, headers) {
    const response = await open(path, headers);
    let body = "";
    for await (const chunk of response) body += chunk;
    return { status: response.statusCode, headers: response.headers, body };
  }
  async function stop() {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.equal(server.listening, false);
    assert.ok(closed, "watcher cleanup ran");
  }
  return { call, open, stop, rootDir, distDir };
}

test("serves the bundle and limits SPA fallback to HTML navigation", async (t) => {
  const { call } = await fixture(t);
  for (const [path, mime, body] of [
    ["/", "text/html", "<main>RelayDock</main>"], ["/app.js?v=1", "text/javascript", "void 0"],
    ["/app.css", "text/css", "main{}"], ["/flow", "text/html", "<main>RelayDock</main>"],
  ]) {
    const res = await call(path, { accept: "text/html" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"].split(";")[0], mime);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.body, body);
  }
  for (const path of ["/api/missing", "/__izu/cli/open", "/missing.js"]) {
    assert.equal((await call(path, { accept: "text/html" })).status, 404);
  }
  assert.equal((await call("/board", { accept: "application/json" })).status, 404);
});

test("denies private names, traversal and filesystem aliases before fallback", async (t) => {
  const { call, rootDir, distDir } = await fixture(t);
  const registry = join(rootDir, "office-agents.json");
  writeFileSync(registry, "private");
  linkSync(registry, join(distDir, "alias.json"));
  const outside = join(rootDir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "data.json"), "private");
  symlinkSync(outside, join(distDir, "escape"), "junction");
  for (const path of ["/relaydock-schedules.json", "/relaydock-schedule-state.json", "/office-apps.json",
    "/nested/OFFICE-PROJECTS.JSON?raw", "/office-agents.json", "/.env", "/.git/config", "/node_modules/a",
    "/file.tmp", "/../package.json", "/%2e%2e/package.json", "/%252e%252e%252fpackage.json",
    "/..%5cpackage.json", "/%00", "/alias.json", "/escape/data.json"]) {
    assert.equal((await call(path, { accept: "text/html" })).status, 403, path);
  }
});

test("watch and SSE preserve local checks and close with an active stream", { timeout: 5000 }, async (t) => {
  const { call, open, stop } = await fixture(t);
  for (const path of ["/__izu/watch", "/__izu/stream"]) {
    assert.equal((await call(path, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await call(path, { host: "example.invalid" })).status, 403);
    assert.equal((await call(path + "/extra")).status, 404);
  }
  const watch = await call("/__izu/watch?since=1");
  assert.equal(watch.status, 200);
  assert.ok(JSON.parse(watch.body).projects);
  const stream = await open("/__izu/stream?since=1");
  assert.equal(stream.statusCode, 200);
  assert.match(stream.headers["content-type"], /^text\/event-stream/);
  const [chunk] = await once(stream, "data");
  assert.match(chunk.toString(), /^event: snapshot\ndata: /);
  const disconnected = new Promise((resolve) => stream.once("close", resolve));
  await stop();
  await disconnected;
});
