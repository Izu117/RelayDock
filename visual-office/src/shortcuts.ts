/**
 * Global single-key shortcuts for the office page: N composer, M board / map, G next pending gate, / project filter, 1–9 projects in board
 * order (the six fixed projects keep 1–6; discovered ones follow). Pure: the page decides what each action does. A modifier, a held key, an open composer or typing in a field
 * always wins, so a shortcut never steals a keystroke.
 */
export type ShortcutAction =
  | { kind: "composer" }
  | { kind: "toggle-view" }
  | { kind: "next-gate" }
  | { kind: "focus-filter" }
  | { kind: "select-project"; projectId: string }
  | null;

export type ShortcutEvent = { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; repeat?: boolean; defaultPrevented?: boolean; isComposing?: boolean; target?: unknown };

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const EDITABLE_VALUES = new Set(["", "true", "plaintext-only"]);
type Node = { tagName?: unknown; isContentEditable?: unknown; getAttribute?: (name: string) => string | null; parentElement?: unknown; parent?: unknown };

/** True for form fields and contenteditable regions (own attribute or an ancestor's); works on real and minimal DOMs. */
export function isEditableTarget(target: unknown): boolean {
  for (let node = target as Node | null | undefined, depth = 0; node && typeof node === "object" && depth < 64; depth++) {
    if (typeof node.tagName === "string" && EDITABLE_TAGS.has(node.tagName.toUpperCase())) return true;
    if (node.isContentEditable === true) return true;
    const editable = typeof node.getAttribute === "function" ? node.getAttribute("contenteditable") : null;
    if (editable !== null && EDITABLE_VALUES.has(editable.toLowerCase())) return true;
    if (editable !== null && editable.toLowerCase() === "false") return false;
    node = (node.parentElement ?? node.parent) as Node | null | undefined;
  }
  return false;
}

export function resolveShortcut(event: ShortcutEvent, state: { composerOpen: boolean; projectIds: readonly string[] }): ShortcutAction {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return null;
  // An IME (Vietnamese Telex/VNI and others) owns every key while it composes; Chromium reports those keys as "Process".
  if (event.isComposing === true || event.key === "Process") return null;
  if (state.composerOpen || isEditableTarget(event.target)) return null;
  switch (event.key) {
    case "n": case "N": return { kind: "composer" };
    case "m": case "M": return { kind: "toggle-view" };
    case "g": case "G": return { kind: "next-gate" };
    case "/": return { kind: "focus-filter" };
  }
  if (/^[1-9]$/.test(event.key)) {
    const projectId = state.projectIds[Number(event.key) - 1];
    if (projectId) return { kind: "select-project", projectId };
  }
  return null;
}

type Focusable = { focus(options?: { preventScroll?: boolean }): void };

/**
 * Call before a view switch hides `outgoing`: if focus sits inside it, move focus to `target` (the next view's button)
 * so it is never stranded on a display:none node. Returns true when focus moved.
 */
export function keepFocusVisible<T>(active: T | null, outgoing: Iterable<{ contains(node: T): boolean } | null>, target: Focusable | undefined): boolean {
  if (!active || !target) return false;
  for (const box of outgoing) {
    if (box?.contains(active)) {
      target.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}
