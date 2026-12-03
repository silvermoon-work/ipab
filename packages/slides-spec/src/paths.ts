const TEMPLATE_MOUNT_RE =
  /^templates\/([a-z0-9][a-z0-9-]{0,63})\/template\.yaml$/;

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 1024) return false;
  if (path.startsWith("/") || /[\\:%?#]/u.test(path)) return false;
  for (const ch of path) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  const parts = path.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

export function normalizeAssetPath(path: string): string {
  let normalized = path;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!isSafeRelativePath(normalized)) {
    throw new Error(`Unsafe asset path: ${path}`);
  }
  return normalized;
}

export function discoverMountedTemplates(files: readonly string[]): string[] {
  const aliases = new Set<string>();
  for (const file of files) {
    const match = TEMPLATE_MOUNT_RE.exec(file);
    if (match?.[1] !== undefined) {
      aliases.add(match[1]);
    }
  }
  return [...aliases].sort();
}
