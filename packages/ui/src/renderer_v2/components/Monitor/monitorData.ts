import type { MonitorSnapshot } from '../../lib/ipcTypes'

type ResourceSnapshot = MonitorSnapshot
type DiskEntry = NonNullable<ResourceSnapshot['disks']>[number]
type ProcessEntry = NonNullable<ResourceSnapshot['processes']>[number]
type GpuEntry = NonNullable<ResourceSnapshot['gpus']>[number]

/** A GPU with its 0-based position in `snapshot.gpus`, which names unnamed devices. */
export type MonitorGpuEntry = GpuEntry & { position: number }

export const resolveMonitorGpuEntries = (
  gpus: readonly GpuEntry[] | null | undefined
): MonitorGpuEntry[] => (gpus || []).map((gpu, position) => ({ ...gpu, position }))

/** Reported GPU name, or "GPU n" (1-based snapshot position) for devices without one. */
export const resolveGpuDisplayName = (gpu: Pick<MonitorGpuEntry, 'name' | 'position'>): string =>
  gpu.name?.trim() || `GPU ${gpu.position + 1}`

const resolveBaseName = (path: string): string => {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/**
 * Human-readable process name. Backends report the executable's name. A macOS sample can
 * still carry `ps`'s executable path cut at 16 characters ("/Applications/De") for a process
 * that exited mid-sample; its name then comes from the command line, up to the first
 * whitespace past that cut. Where a path with spaces ends cannot be told from the command
 * line, so this never extends into the arguments.
 */
export const resolveProcessDisplayName = (process: {
  name?: ProcessEntry['name']
  command?: ProcessEntry['command']
}): string => {
  const name = (process.name || '').trim()
  if (name && !name.startsWith('/')) {
    return name
  }

  const command = (process.command || '').trim()
  if (!name || !command.startsWith(name)) {
    return name || command
  }

  const nextWhitespace = command.slice(name.length).search(/\s/)
  const executablePath =
    nextWhitespace < 0 ? command : command.slice(0, name.length + nextWhitespace)
  return resolveBaseName(executablePath) || name
}

export const resolvePrimaryDisk = (snapshot: ResourceSnapshot): DiskEntry | undefined => {
  const disks = snapshot.disks || []
  if (disks.length === 0) {
    return undefined
  }

  const platform = snapshot.system?.platform || 'unknown'
  if (platform === 'windows') {
    return (
      disks.find((entry: DiskEntry) => /^c:\\/i.test(entry.mountPoint)) ||
      disks.find((entry: DiskEntry) => /^[a-z]:\\/i.test(entry.mountPoint)) ||
      disks[0]
    )
  }

  if (platform === 'darwin') {
    return (
      disks.find((entry: DiskEntry) => entry.mountPoint === '/System/Volumes/Data') ||
      disks.find((entry: DiskEntry) => entry.mountPoint === '/') ||
      disks[0]
    )
  }

  if (platform === 'linux') {
    return (
      disks.find((entry: DiskEntry) => entry.mountPoint === '/') ||
      disks.find((entry: DiskEntry) => entry.mountPoint === '/home') ||
      disks[0]
    )
  }

  return disks[0]
}
