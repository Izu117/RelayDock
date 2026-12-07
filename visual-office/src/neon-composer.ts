import { boardRooms } from "./board-model.ts";
import { focusIndex } from "./event-feed.ts";
import { roomsFor } from "./office-rooms.ts";
import type { Connection, OfficeSnapshot } from "./office-snapshot.ts";
import { brainName, workspacePath } from "./project-actions.ts";

export const NEON_PRESETS = {
  survey: { label: "Explore", prompt: "Survey the current state and outline a short plan before changing anything." },
  fix: { label: "Fix bug", prompt: "Reproduce the bug, find the root cause and propose a minimal fix." },
  audit: { label: "Audit", prompt: "Independently review risks, security and verification gaps." },
  custom: { label: "Custom", prompt: "" },
} as const;

type Preset = keyof typeof NEON_PRESETS;
type Telemetry = { snapshot: OfficeSnapshot | null; connection: Connection };
type Command = Telemetry & { projectId: string; preset: Preset; instruction: string };

/** Project choices follow the board's catalog. */
const projectsFor = (snapshot: OfficeSnapshot | null) => boardRooms(roomsFor(snapshot));
const MAX_INSTRUCTION = 1200;
const EMPTY_HINT = "Type a request or pick a preset to get a command to copy.";

function liveGates(watchKey: string, { connection, snapshot }: Telemetry): readonly string[] {
  return connection === "connected" ? (snapshot?.desks[watchKey]?.sharedBrain?.gates ?? []) : [];
}

export function buildNeonCommand({ projectId, preset, instruction, ...telemetry }: Command): string | null {
  const room = projectsFor(telemetry.snapshot).find(({ id }) => id === projectId);
  if (!room?.watchKey) return null;
  const root = workspacePath(room.id, telemetry.snapshot?.catalog);
  const brain = telemetry.snapshot?.brainRoot ? brainName(room.id, telemetry.snapshot?.catalog) : null;
  if (!root) return null;

  const typed = instruction.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  const capped = typed.slice(0, MAX_INSTRUCTION).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  const request = capped || NEON_PRESETS[preset]?.prompt;
  if (!request) return null;

  const gates = liveGates(room.watchKey, telemetry);
  return [
    `[Project: ${room.name} · ${root}]`,
    ...(brain ? [`Shared Brain: handoffs/${brain}.md · projects/${brain}.md`] : []),
    ...(gates.length ? [`Pending gates: ${gates.join("; ")}`] : []),
    `Request: ${request}`,
  ].join("\n");
}

function isVisibleTrigger(node: HTMLElement | SVGElement | null): boolean {
  if (!node?.isConnected || ("offsetParent" in node && node.offsetParent === null)) return false;
  const rect = node.getBoundingClientRect?.();
  return !rect || rect.width !== 0 || rect.height !== 0;
}

export function createNeonComposer(writeClipboard: (text: string) => Promise<boolean>, doc: Document = document, fallbackTrigger?: HTMLElement) {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const setText = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text; };
  const button = (text: string, attrs: Record<string, string> = {}) => el("button", { type: "button", ...attrs }, text);
  const dialog = el("dialog", {
    id: "neon-composer", class: "neon-composer", "aria-modal": "true",
    "aria-labelledby": "neon-composer-title", "aria-describedby": "neon-composer-description",
  });
  const panel = el("div", { class: "neon-composer-panel" });
  const projectGroup = el("div", { class: "neon-composer-projects", role: "group", "aria-labelledby": "neon-composer-projects" });
  const presetGroup = el("div", { class: "neon-composer-presets", role: "group", "aria-labelledby": "neon-composer-presets" });
  const instruction = el("textarea", { id: "neon-composer-instruction", rows: "2", maxlength: String(MAX_INSTRUCTION), autofocus: "" });
  const preview = el("pre", { "aria-labelledby": "neon-composer-preview", tabindex: "0" });
  const status = el("p", { class: "neon-composer-status", role: "status" });
  const copy = button("Copy command (Ctrl+Enter)", { class: "neon-composer-copy", "aria-keyshortcuts": "Control+Enter Meta+Enter" });
  const closeButton = button("Close");
  const actions = el("div", { class: "neon-composer-actions" });
  actions.append(closeButton, copy);
  panel.append(
    el("h2", { id: "neon-composer-title" }, "Neon Composer"),
    el("p", { id: "neon-composer-description" }, "Build a standard command to paste (Ctrl+V) into the Neon chat you already have open — it never opens a new session."),
    el("h3", { id: "neon-composer-projects" }, "Project"), projectGroup,
    el("h3", { id: "neon-composer-presets" }, "Presets"), presetGroup,
    el("label", { for: instruction.id }, "Request"), instruction,
    el("h3", { id: "neon-composer-preview" }, "Preview"), preview,
    actions, status,
  );
  dialog.append(panel);
  doc.body.append(dialog);

  let telemetry: Telemetry = { snapshot: null, connection: "connecting" };
  let projects = projectsFor(null);
  let projectId = projects[0].id;
  let preset: Preset = "custom";
  let brief: string | null = null;
  let feedbackVersion = 0;
  let trigger: HTMLElement | SVGElement | null = null;

  const projectButton = (room: (typeof projects)[number]) => {
    const choice = button(room.name, { "data-neon-project": room.id });
    const badge = el("span", { class: "neon-composer-gate", hidden: "" });
    choice.append(badge);
    choice.addEventListener("click", () => { projectId = room.id; paint(); });
    projectGroup.append(choice);
    return { room, choice, badge };
  };
  let projectButtons = projects.map(projectButton);
  // Keep the grid in catalog order and retain focus across moves and removals.
  function syncProjects(): void {
    const next = projectsFor(telemetry.snapshot);
    const sameIds = next.map(({ id }) => id).join("\n") === projects.map(({ id }) => id).join("\n");
    if (sameIds && next.every((room, index) => room.name === projects[index].name)) return;
    const focusedAt = projectButtons.findIndex(({ choice }) => choice === doc.activeElement);
    const focusedId = projectButtons[focusedAt]?.room.id;
    projects = next;
    const ids = next.map(({ id }) => id);
    const keep = new Set(ids);
    for (const item of projectButtons) if (!keep.has(item.room.id)) item.choice.remove();
    const have = new Map(projectButtons.map((item) => [item.room.id, item]));
    projectButtons = next.map((room) => {
      const item = have.get(room.id);
      if (!item) return projectButton(room);
      // Rename in place: the label is the button's first text node; the gate badge child stays.
      if (item.room.name !== room.name && item.choice.firstChild?.nodeType === 3) item.choice.firstChild.nodeValue = room.name;
      return { ...item, room };
    });
    projectButtons.forEach(({ choice }, index) => {
      const current = projectGroup.children[index];
      if (choice !== current) projectGroup.insertBefore(choice, current ?? null);
    });
    if (focusedId) {
      const { choice } = projectButtons[focusIndex(ids, focusedId, focusedAt)];
      if (doc.activeElement !== choice) choice.focus({ preventScroll: true });
    }
    if (!keep.has(projectId)) projectId = projects[0].id;
  }
  const presetButtons = (Object.keys(NEON_PRESETS) as Preset[]).map((id) => {
    const choice = button(NEON_PRESETS[id].label, { "data-neon-preset": id });
    choice.addEventListener("click", () => { preset = id; paint(); });
    presetGroup.append(choice);
    return { id, choice };
  });

  function pressed(node: HTMLButtonElement, value: boolean): void {
    if (node.getAttribute("aria-pressed") !== String(value)) node.setAttribute("aria-pressed", String(value));
  }

  function paint(): void {
    syncProjects();
    for (const { room, choice, badge } of projectButtons) {
      pressed(choice, room.id === projectId);
      const count = liveGates(room.watchKey!, telemetry).length;
      setText(badge, count ? `${count} pending gate${count === 1 ? "" : "s"}` : "");
      badge.hidden = !count;
    }
    for (const { id, choice } of presetButtons) pressed(choice, id === preset);
    const next = buildNeonCommand({ projectId, preset, instruction: instruction.value, ...telemetry });
    if (next !== brief) {
      feedbackVersion++;
      setText(status, "");
    }
    brief = next;
    setText(preview, brief ?? EMPTY_HINT);
    copy.disabled = brief === null;
  }

  function close(): void {
    if (!dialog.open) return;
    feedbackVersion++;
    dialog.close();
    const focusTarget = isVisibleTrigger(trigger) ? trigger : fallbackTrigger;
    trigger = null;
    focusTarget?.focus({ preventScroll: true });
  }

  async function copyBrief(): Promise<void> {
    if (!dialog.open || brief === null) return;
    const version = ++feedbackVersion;
    setText(status, "");
    let done = false;
    try { done = await writeClipboard(brief); } catch { /* Show the same feedback when the clipboard rejects. */ }
    if (version === feedbackVersion) setText(status, done ? "Copied — paste Ctrl+V into Neon chat" : "Copy failed");
  }

  instruction.addEventListener("input", paint);
  dialog.addEventListener("keydown", (event) => {
    if (!dialog.open || event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) void copyBrief();
  });
  copy.addEventListener("click", () => void copyBrief());
  closeButton.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  let backdropPressed = false;
  dialog.addEventListener("pointerdown", (event) => { backdropPressed = event.target === dialog; });
  dialog.addEventListener("click", (event) => { if (backdropPressed && event.target === dialog) close(); });

  return {
    open(selected: string): void {
      if (dialog.open) return;
      const active = doc.activeElement;
      trigger = active && "focus" in active ? active as HTMLElement | SVGElement : null;
      syncProjects();
      projectId = projects.some(({ id }) => id === selected) ? selected : projects[0].id;
      preset = "custom";
      instruction.value = "";
      setText(status, "");
      paint();
      dialog.showModal();
    },
    update(snapshot: OfficeSnapshot | null, connection: Connection): void {
      telemetry = { snapshot, connection };
      if (dialog.open) paint();
    },
  };
}
