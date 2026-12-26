export function normalizeRemotePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function isAbsoluteRemotePath(remotePath: string): boolean {
  return remotePath.startsWith("/") || /^[A-Za-z]:\//.test(remotePath);
}

export function joinRemotePath(basePath: string, childName: string): string {
  if (!basePath) return childName;
  if (basePath === "/") return `/${childName}`;
  if (/^[A-Za-z]:\/$/.test(basePath)) return `${basePath}${childName}`;
  return `${basePath.replace(/\/+$/, "")}/${childName}`;
}

/** Cleans a path reported by the remote shell. Null means there was nothing usable. */
export function normalizeDecodedRemotePath(decodedPath: string): string | null {
  if (typeof decodedPath !== "string" || decodedPath.length === 0) {
    return null;
  }
  const sanitized = decodedPath.replace(/[\u0000-\u001f\u007f]/g, "");
  return sanitized.length > 0 ? sanitized : null;
}
