import { lstatSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";

// Check from the root down so lstat never intentionally traverses a link or junction.
export function linkFreeStat(path) {
  try {
    const resolved = resolve(path);
    const { root } = parse(resolved);
    const parts = resolved.slice(root.length).split(sep).filter(Boolean);
    if (parts.length === 0) return null;

    // Windows drive roots can be volume mount points. Start at the first component below the root.
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    const leaf = lstatSync(join(current, parts[parts.length - 1]));
    return leaf.isSymbolicLink() ? null : leaf;
  } catch { return null; }
}
