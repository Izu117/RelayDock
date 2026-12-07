/** `watchKey` is the project key in /__izu/watch. A room without one has no project assigned and never reads activity. */
export type RoomConfig = { id: string; name: string; watchKey: string | null };

/** Demo rooms also provide the initial board layout while the live catalog loads. */
export const rooms: readonly RoomConfig[] = [
  { id: "alpha", name: "Alpha", watchKey: "alpha" },
  { id: "beta", name: "Beta", watchKey: "beta" },
  { id: "gamma", name: "Gamma", watchKey: "gamma" },
  { id: "delta", name: "Delta", watchKey: "delta" },
  { id: "epsilon", name: "Epsilon", watchKey: "epsilon" },
  { id: "relay", name: "RelayDock", watchKey: "relay" },
  { id: "unassigned", name: "Workshop", watchKey: null },
];

/** Watch keys the snapshot must contain, one per assigned room. */
export const watchKeys: readonly string[] = rooms.flatMap((room) => room.watchKey ? [room.watchKey] : []);

/**
 * The live watcher supplies the room order. Legacy snapshots can still extend the demo layout.
 */
export function roomsFor(snapshot: { catalog?: readonly { id: string; name: string }[]; replaceCatalog?: boolean } | null | undefined): readonly RoomConfig[] {
  if (snapshot?.replaceCatalog === true) {
    return [...(snapshot.catalog ?? []).map((entry) => ({ id: entry.id, name: entry.name, watchKey: entry.id })), ...rooms.filter((room) => !room.watchKey)];
  }
  const extra = (snapshot?.catalog ?? []).filter((entry) => !rooms.some((room) => room.id === entry.id));
  if (!extra.length) return rooms;
  const assigned = rooms.filter((room) => room.watchKey);
  return [...assigned, ...extra.map((entry) => ({ id: entry.id, name: entry.name, watchKey: entry.id })), ...rooms.filter((room) => !room.watchKey)];
}
