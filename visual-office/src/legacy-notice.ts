export const legacyNoticeText = "The 2D Office and Studio views have been removed. You are viewing the Work Board.";

/**
 * One compact, dismissible notice for a retired-scene URL. It is built once at load and never by the poll, so a dismissed
 * notice stays gone. Dismissing moves focus to `fallback` only when the dismiss button itself had focus.
 */
export function mountLegacyNotice(host: HTMLElement, alias: string | null, fallback: () => HTMLElement | undefined, doc: Document = document): HTMLElement | null {
  if (!alias) return null;
  const notice = doc.createElement("p");
  notice.className = "board-legacy";
  notice.setAttribute("role", "note");
  const text = doc.createElement("span");
  text.textContent = legacyNoticeText;
  const dismiss = doc.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "Close";
  dismiss.setAttribute("aria-label", "Dismiss notice");
  dismiss.addEventListener("click", () => {
    const hadFocus = doc.activeElement === dismiss;
    notice.remove();
    if (hadFocus) fallback()?.focus({ preventScroll: true });
  });
  notice.append(text, dismiss);
  host.prepend(notice);
  return notice;
}
