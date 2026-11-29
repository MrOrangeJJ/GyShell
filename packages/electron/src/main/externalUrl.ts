/** Schemes GyShell hands to the OS: web pages and mail addresses. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/** Whether a URL may be opened with the system browser or mail app (any letter case of the scheme). */
export const isExternallyOpenableUrl = (url: unknown): url is string => {
  if (typeof url !== 'string' || !url) return false
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(url).protocol)
  } catch {
    return false
  }
}
