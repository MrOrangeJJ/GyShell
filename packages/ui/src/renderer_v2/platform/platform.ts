/** The platform the preload reports, else undefined (also outside a browser, as in Node specs). */
const reportedPlatform = (): string | undefined => {
  const plat = typeof window === 'undefined' ? undefined : (window as any)?.gyshell?.system?.platform
  return typeof plat === 'string' ? plat : undefined
}

const userAgent = (): string => (typeof navigator === 'undefined' ? '' : navigator.userAgent.toLowerCase())

export function isWindows(): boolean {
  const plat = reportedPlatform()
  if (plat !== undefined) return plat === 'win32'
  return userAgent().includes('windows')
}

export function isLinux(): boolean {
  const plat = reportedPlatform()
  if (plat !== undefined) return plat === 'linux'
  const ua = userAgent()
  return ua.includes('linux') && !ua.includes('android')
}
