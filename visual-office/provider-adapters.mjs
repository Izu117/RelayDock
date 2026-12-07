// Read-only providers share lane identities while keeping their existing evidence readers.
const descriptor = (provider, kind, role, identity = {}) => Object.freeze({ provider, kind, role, ...identity });

export const PROVIDER_ADAPTERS = Object.freeze({
  antigravity: Object.freeze({
    core: descriptor("antigravity", "core", "Coordinator", {
      id: "neon", name: "Antigravity · Neon", short: "Neon",
    }),
    model: descriptor("antigravity", "model", "Dynamic model"),
  }),
  claude: Object.freeze({ core: descriptor("claude", "core", "Lead Coder", { id: "claude" }) }),
  codex: Object.freeze({
    core: descriptor("codex", "core", "Backend & Audit", { id: "codex", name: "Codex", short: "Codex" }),
    parallel: descriptor("codex", "parallel", "Parallel lane"),
    model: descriptor("codex", "model", "Dynamic model"),
  }),
  external: Object.freeze({ lane: descriptor("external", "external", "External agent") }),
  cursor: Object.freeze({ lane: descriptor("cursor", "ide", "IDE Agent", { id: "cursor", name: "Cursor · Agent", short: "Cursor" }) }),
});

export const IDE_NAMES = Object.freeze({ antigravity: "Antigravity", cursor: "Cursor", vscode: "VS Code" });
export const IDE_OPEN_LABEL = "IDE open";
