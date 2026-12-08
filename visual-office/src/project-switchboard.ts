/**
 * The "Tracked projects" drawer: one switch per project, shown in place of the project details (not modal, so the board
 * and map stay usable). It only reports choices through its callbacks; the page owns the state and its persistence.
 */
export type SwitchboardItem = {
  id: string;
  name: string;
  tone: "running" | "recent" | "quiet" | "unknown";
  statusText: string;
  gateCount: number;
  tracked: boolean;
};
/** `live`: tones and gates describe current data, so "Active only" may act on them. */
export type SwitchboardMeta = { live: boolean };
type Options = {
  onToggle: (id: string, tracked: boolean) => void;
  onSetAll: () => void;
  onOnlyActive: () => void;
  /** Carries data-drawer="detail" | "tracked", which drives the stylesheet. */
  host: HTMLElement;
  /** The content the drawer covers; inert while the drawer is open. */
  detailPane: HTMLElement;
  trigger?: HTMLElement;
  doc?: Document;
};

const KEEP_ONE = "Keep at least one project tracked";

/** What "Active only" keeps: running, recent or gated projects. */
export const isActiveItem = (item: Pick<SwitchboardItem, "tone" | "gateCount">): boolean =>
  item.tone === "running" || item.tone === "recent" || item.gateCount > 0;

export function createProjectSwitchboard({ onToggle, onSetAll, onOnlyActive, host, detailPane, trigger, doc = document }: Options) {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  // Writes only on change: update() runs with every repaint of the page.
  const setText = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text; };
  const setAttr = (node: HTMLElement, name: string, value: string | null) => {
    if (node.getAttribute(name) === value) return;
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
  };

  const panel = el("section", {
    id: "project-switchboard", class: "ps-drawer",
    "aria-labelledby": "project-switchboard-title", "aria-describedby": "project-switchboard-desc", "aria-hidden": "true",
  });
  const closeButton = el("button", { type: "button", class: "ps-close", "aria-label": "Done, return to project details" }, "Done");
  const count = el("p", { class: "ps-count", role: "status" });
  const allOn = el("button", { type: "button", class: "ps-action", "data-action": "all" }, "All on");
  const activeOnly = el("button", { type: "button", class: "ps-action", "data-action": "active" }, "Active only");
  const list = el("ul", { class: "ps-list" });
  const note = el("p", { class: "ps-note", hidden: "" }, KEEP_ONE + ".");
  const header = el("div", { class: "ps-header" });
  header.append(el("h2", { id: "project-switchboard-title" }, "Tracked projects"), closeButton);
  const actions = el("div", { class: "ps-actions" });
  actions.append(allOn, activeOnly);
  const summary = el("div", { class: "ps-summary" });
  summary.append(count, actions);
  panel.append(header,
    el("p", { id: "project-switchboard-desc", class: "ps-desc" }, "Toggle projects shown on the board and map."),
    summary, list, note);
  const setInert = (node: HTMLElement, inert: boolean) => { if ("inert" in node) node.inert = inert; };
  setInert(panel, true);

  const makeRow = (id: string) => {
    const row = el("li", { class: "ps-row" });
    const name = el("span", { class: "ps-name" });
    const status = el("span", { class: "ps-status" });
    const gate = el("span", { class: "ps-gate", hidden: "" });
    const meta = el("span", { class: "ps-meta" });
    meta.append(status, gate);
    const text = el("span", { class: "ps-text" });
    text.append(name, meta);
    const toggle = el("button", { type: "button", class: "ps-switch", role: "switch", "data-project": id });
    toggle.append(el("span", { class: "ps-thumb", "aria-hidden": "true" }));
    toggle.addEventListener("click", () => {
      if (toggle.getAttribute("disabled") === null) onToggle(id, toggle.getAttribute("aria-checked") !== "true");
    });
    row.append(el("span", { class: "ps-dot", "aria-hidden": "true" }), text, toggle);
    return { row, name, status, gate, toggle };
  };
  const rows = new Map<string, ReturnType<typeof makeRow>>();
  let order = "";
  let opener = trigger;

  /** A focused control that gets disabled would drop focus out of the drawer. */
  const setDisabled = (node: HTMLElement, disabled: boolean) => {
    if (disabled && doc.activeElement === node) closeButton.focus({ preventScroll: true });
    setAttr(node, "disabled", disabled ? "" : null);
  };

  function update(items: readonly SwitchboardItem[], { live }: SwitchboardMeta): void {
    const nextOrder = items.map((item) => item.id).join("\n");
    if (nextOrder !== order) {
      order = nextOrder;
      const focused = [...rows.values()].find(({ toggle }) => toggle === doc.activeElement)?.toggle;
      for (const { row } of rows.values()) row.remove();
      const kept = new Map(items.map((item) => [item.id, rows.get(item.id) ?? makeRow(item.id)]));
      rows.clear();
      for (const [id, entry] of kept) { rows.set(id, entry); list.append(entry.row); }
      if (focused) ([...rows.values()].some(({ toggle }) => toggle === focused) ? focused : closeButton).focus({ preventScroll: true });
    }
    const tracked = items.filter((item) => item.tracked).length;
    for (const item of items) {
      const { row, name, status, gate, toggle } = rows.get(item.id)!;
      setAttr(row, "data-tracked", String(item.tracked));
      setAttr(row, "data-tone", item.tone);
      setText(name, item.name);
      setText(status, item.tracked ? item.statusText : `Hidden · ${item.statusText}`);
      setText(gate, item.gateCount > 0 ? `${item.gateCount} ${item.gateCount === 1 ? "gate" : "gates"}` : "");
      setAttr(gate, "hidden", item.gateCount > 0 ? null : "");
      setAttr(toggle, "aria-checked", String(item.tracked));
      setAttr(toggle, "aria-label", `Track ${item.name}`);
      const last = item.tracked && tracked === 1;
      setDisabled(toggle, last);
      setAttr(toggle, "title", last ? KEEP_ONE : null);
    }
    setText(count, `${tracked} of ${items.length} tracked`);
    setDisabled(allOn, tracked === items.length);
    const anyActive = items.some(isActiveItem);
    setDisabled(activeOnly, !live || !anyActive || items.every((item) => item.tracked === isActiveItem(item)));
    setAttr(note, "hidden", tracked === 1 ? null : "");
  }

  const isOpen = () => host.dataset.drawer === "tracked";

  function show(open: boolean): void {
    host.dataset.drawer = open ? "tracked" : "detail";
    panel.setAttribute("aria-hidden", String(!open));
    setInert(panel, !open);
    detailPane.setAttribute("aria-hidden", String(open));
    setInert(detailPane, open);
    opener?.setAttribute("aria-expanded", String(open));
  }

  function close(restoreFocus = true): void {
    if (!isOpen()) return;
    show(false);
    if (restoreFocus) opener?.focus({ preventScroll: true });
  }

  function open(from?: HTMLElement): void {
    if (isOpen()) return;
    opener = from ?? opener;
    show(true);
    const first = [...rows.values()].find(({ toggle }) => toggle.getAttribute("disabled") === null)?.toggle;
    (first ?? closeButton).focus({ preventScroll: true });
    // Narrow layouts stack the right column below the board.
    if (typeof window !== "undefined" && window.innerWidth <= 980) host.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }

  const toggle = (from?: HTMLElement) => { if (isOpen()) close(); else open(from); };

  allOn.addEventListener("click", () => { if (allOn.getAttribute("disabled") === null) onSetAll(); });
  activeOnly.addEventListener("click", () => { if (activeOnly.getAttribute("disabled") === null) onOnlyActive(); });
  closeButton.addEventListener("click", () => close());
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    close();
  });

  return { panel, open, close, toggle, update, isOpen };
}
