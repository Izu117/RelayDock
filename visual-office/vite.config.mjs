import { defineConfig } from "vite";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { verifiedRoot, verifyGitRoot } from "./cli-bridge.mjs";
import { OFFICE_AGENTS_FILE, OFFICE_PROJECTS_FILE, sessionWatch } from "./session-watch.mjs";

const protectedFile = /(?:^|\/)(?:office-(?:agents|projects|apps)|relaydock-(?:schedules|schedule-state))\.json(?:[:. /?#]|$)/i;
const watchRegistries = [OFFICE_AGENTS_FILE, OFFICE_PROJECTS_FILE, join(dirname(OFFICE_AGENTS_FILE), "office-apps.json")];
const windows = process.platform === "win32";
const fsPrefix = "/@fs/";

function requestFiles(path, root) {
  if (!path.startsWith(fsPrefix)) return [join(root, path)];
  const localPath = path.slice(fsPrefix.length);
  if (windows && /^[a-z]:\//i.test(localPath)) {
    // Vite's transform resolves the explicit drive; its raw static server uses the current drive.
    return [...new Set([resolve(localPath), resolve(localPath.slice(2))])];
  }
  return [resolve(`/${localPath}`)];
}

function fileIdentity(file) {
  try {
    // Compare the base file for Windows streams and names with trailing dots or spaces.
    const base = windows ? file.replace(/:[^\\]*$/, "").replace(/[. ]+$/, "") : file;
    const real = realpathSync.native(base);
    const { dev, ino } = statSync(real, { bigint: true });
    return { real: windows ? real.toLowerCase() : real, dev, ino };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function isProtectedRequest(path, root, registries) {
  // Vite can decode once in transform middleware and again during file resolution.
  let paths = [path];
  for (let pass = 0; pass < 2; pass++) {
    const decoded = new Set(paths.flatMap((value) => [decodeURI(value), decodeURIComponent(value)]));
    for (const value of decoded) {
      const candidatePath = value.replace(/\\/g, "/");
      const normalized = posix.normalize(`/${candidatePath}`);
      if (protectedFile.test(candidatePath) || protectedFile.test(normalized)) return true;
      for (const file of requestFiles(normalized, root)) {
        const candidate = fileIdentity(file);
        if (candidate && registries.some((registry) => {
          const target = fileIdentity(registry);
          return target && (candidate.real === target.real ||
            (candidate.ino !== 0n && candidate.dev === target.dev && candidate.ino === target.ino));
        })) return true;
      }
    }
    paths = [...decoded].filter((value) => /%[\da-f]{2}/i.test(value));
    if (paths.length === 0) break;
  }
  return false;
}

const protectOfficeAgents = {
  name: "protect-office-agents",
  configureServer(server) {
    const { root } = server.config;
    const scheduleDirs = [root, resolve(root, "../runs/phase3a-lab")];
    if (process.env.LOCALAPPDATA) scheduleDirs.push(join(process.env.LOCALAPPDATA, "RelayDock"));
    const registries = [...new Set([
      ...watchRegistries, ...watchRegistries.map((file) => join(root, basename(file))),
      ...scheduleDirs.flatMap((dir) => [join(dir, "relaydock-schedules.json"), join(dir, "relaydock-schedule-state.json")]),
    ])];
    server.middlewares.use((req, res, next) => {
      const path = (req.url ?? "").split(/[?#]/, 1)[0];
      let blocked = true;
      try {
        blocked = isProtectedRequest(path, root, registries);
      } catch {
        // A malformed URL or unexpected filesystem error cannot be checked safely.
      }
      if (!blocked) return next();
      res.statusCode = 403;
      res.end("Forbidden");
    });
  },
};

const plugins = [protectOfficeAgents];
if (process.env.RELAYDOCK_ENABLE_DEV_RUNNER === "1") {
  // Keep the optional module out of Vite's config bundle for public exports.
  const runnerModule = new URL("./background-runner.mjs", import.meta.url).href;
  const { backgroundRunner } = await import(runnerModule);
  plugins.push(backgroundRunner(verifiedRoot, verifyGitRoot));
}
plugins.push(sessionWatch());

export default defineConfig({
  publicDir: false,
  server: { cors: false },
  plugins,
});
