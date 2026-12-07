import { lstatSync } from "node:fs";
import { join, parse, sep } from "node:path";

// Check from the root down so lstat never intentionally traverses a link or junction.
export function linkFreeStat(path) {
  const { root } = parse(path);
  if (!root) return null;
  try {
    let current = root;
    let info = lstatSync(current);
    for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
      current = join(current, part);
      info = lstatSync(current);
    }
    return info.isSymbolicLink() ? null : info;
  } catch { return null; }
}
