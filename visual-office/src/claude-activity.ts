import type { Desk } from "./office-snapshot.ts";

// Use the runtime's local timezone and compose the display from numeric parts.
const localClock = new Intl.DateTimeFormat("en-GB", {
  hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const split = (at: number) => Object.fromEntries(localClock.formatToParts(at).map((part) => [part.type, part.value]));

/** HH:mm for today, MM-DD HH:mm on another day, and YYYY-MM-DD HH:mm across years. */
export function activityTime(at: number, now: number): string {
  const a = split(at);
  const n = split(now);
  const clock = `${a.hour}:${a.minute}`;
  if (a.year === n.year && a.month === n.month && a.day === n.day) return clock;
  return `${a.year === n.year ? "" : a.year + "-"}${a.month}-${a.day} ${clock}`;
}

/**
 * Inspector value for the latest Claude activity. It shows the source timestamp only, never the poll time, so
 * a fresh poll with an unchanged transcript leaves it unchanged.
 */
export function claudeActivityText(desk: Desk | undefined, now: number): string {
  if (!desk) return "—";
  const incomplete = desk.partial?.transcripts === true;
  if (desk.lastActivityAt !== undefined) {
    const time = activityTime(desk.lastActivityAt, now);
    return incomplete ? `${time} (latest seen, may be incomplete)` : time;
  }
  return incomplete ? "Unreadable" : "Not recorded";
}
