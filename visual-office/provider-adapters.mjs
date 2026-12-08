// Read-only providers share lane identities while keeping their existing evidence readers.
const descriptor = (provider, kind, role, identity = {}) => Object.freeze({ provider, kind, role, ...identity });

export const PROVIDER_ADAPTERS = Object.freeze({
  antigravity: Object.freeze({
    core: descriptor("antigravity", "core", "Coordinator", {
      id: "neon", name: "Antigravity · Neon", short: "Neon",
    }),
    model: descriptor("antigravity", "model", "Dynamic model"),
  }),
  claude: Object.freeze({
    core: descriptor("claude", "core", "Lead Coder", { id: "claude" }),
    model: descriptor("claude", "model", "Dynamic model"),
  }),
  codex: Object.freeze({
    core: descriptor("codex", "core", "Backend & Audit", { id: "codex", name: "Codex", short: "Codex" }),
    parallel: descriptor("codex", "parallel", "Parallel lane"),
    model: descriptor("codex", "model", "Dynamic model"),
  }),
  external: Object.freeze({ lane: descriptor("external", "external", "External agent") }),
  cursor: Object.freeze({
    lane: descriptor("cursor", "ide", "IDE Agent", { id: "cursor", name: "Cursor · Agent", short: "Cursor" }),
    model: descriptor("cursor", "model", "Dynamic model"),
  }),
});

export const IDE_NAMES = Object.freeze({ antigravity: "Antigravity", cursor: "Cursor", vscode: "VS Code" });
export const IDE_OPEN_LABEL = "IDE open";

const EFFORTS = new Set(["xlow", "low", "medium", "high", "xhigh", "max"]);

export function cleanEffort(value) {
  const tier = typeof value === "string" ? value.toLowerCase() : null;
  return EFFORTS.has(tier) ? tier : null;
}

export function effortName(tier) {
  if (tier === "xhigh") return "XHigh";
  if (tier === "xlow") return "XLow";
  return tier[0].toUpperCase() + tier.slice(1);
}

export function codexConfigEffort(value) {
  const match = typeof value === "string" && /^model_reasoning_effort=(["']?)([a-z]+)\1$/i.exec(value);
  return match ? cleanEffort(match[2]) : null;
}
