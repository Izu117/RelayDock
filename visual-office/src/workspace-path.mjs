const drive = /^[A-Za-z]:[\\/]/;
const sensitive = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.config|\.local|\.claude|\.codex|\.git|node_modules)$/i;
const windowsSystem = /^(?:Windows|Program Files(?: \(x86\))?|ProgramData|System Volume Information|Documents and Settings)$/i;
const posixSystem = /^(?:bin|boot|dev|etc|lib(?:32|64|x32)?|proc|run|sbin|sys|usr|System|Library|Applications)$/i;

export const windowsWorkspace = (value) => typeof value === "string" && drive.test(value);

/** Validate before normalizing so traversal, device namespaces and ambiguous components cannot be hidden. */
export function localWorkspace(value) {
  if (typeof value !== "string" || value.length > 1024 || !/^[\p{L}\p{M}\p{N} ._()\-+@~/\\:]+$/u.test(value)) return null;
  const windows = windowsWorkspace(value);
  if (!windows && (!value.startsWith("/") || value.includes("\\"))) return null;
  const path = windows ? value.replace(/\//g, "\\") : value;
  const separator = windows ? "\\" : "/";
  const clean = path.endsWith(separator) ? path.slice(0, -1) : path;
  const parts = clean.slice(windows ? 3 : 1).split(separator);
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes(":") || sensitive.test(part))) return null;
  if (parts.some((part) => windows ? part.startsWith("~") : part.includes("~"))) return null;
  const appData = windows ? parts.findIndex((part) => /^AppData$/i.test(part)) : -1;
  if (appData !== -1 && !/^Local\\Temp$/i.test(parts.slice(appData + 1, appData + 3).join("\\"))) return null;
  if (windows && (windowsSystem.test(parts[0]) || parts.some((part) => /[. ]$|^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9])(?:\.|$)/i.test(part)))) return null;
  if (!windows && (posixSystem.test(parts[0]) ||
      (/^private$/i.test(parts[0]) && /^(?:etc|var)$/i.test(parts[1] ?? "") && !/^folders$/i.test(parts[2] ?? "")) ||
      (/^var$/i.test(parts[0]) && !/^(?:tmp|folders)$/i.test(parts[1] ?? "")) ||
      (/^(?:Users|home)$/i.test(parts[0]) && parts.length < 3) || /^root$/i.test(parts[0]))) return null;
  if (windows && /^Users$/i.test(parts[0]) && parts.length < 3) return null;
  return clean;
}

/** A local workspace path suitable for the browser catalog. Keep profile paths server-side. */
export function safeWorkspace(value) {
  const path = localWorkspace(value);
  return path !== null && !/^(?:[A-Za-z]:\\Users|\/(?:Users|home))(?:[\\/]|$)/i.test(path);
}
