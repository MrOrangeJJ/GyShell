import type { MonitorSnapshot } from '../../lib/ipcTypes'

type GpuEntry = NonNullable<MonitorSnapshot['gpus']>[number]

export type MeterTone = 'default' | 'warn' | 'danger' | 'rx' | 'tx'

export const formatBytes = (bytes: number | undefined): string => {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${(bytes / 1024 ** 4).toFixed(1)} TB`
}

export const formatBytesPerSec = (bytesPerSec: number | undefined): string => {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 B/s'
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`
  if (bytesPerSec < 1024 ** 2) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
  if (bytesPerSec < 1024 ** 3) return `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`
  return `${(bytesPerSec / 1024 ** 3).toFixed(1)} GB/s`
}

export const formatPercent = (value: number | undefined): string =>
  value === undefined ? '--' : `${value.toFixed(1)}%`

export const formatMiB = (value: number | undefined): string =>
  formatBytes((Number.isFinite(value) ? Number(value) : 0) * 1024 ** 2)

export const formatWatts = (value: number | undefined): string => {
  if (value === undefined || !Number.isFinite(value)) return '--'
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)} W`
}

const formatMHz = (value: number | undefined): string => {
  if (value === undefined || !Number.isFinite(value)) return '--'
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)} MHz`
}

export const clampPercent = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

/** Pressure tone shared by RAM and storage usage: warn from 70%, danger from 85%. */
export const resolveUsageTone = (percent: number | undefined): MeterTone => {
  if (percent === undefined || !Number.isFinite(percent)) return 'default'
  if (percent >= 85) return 'danger'
  if (percent >= 70) return 'warn'
  return 'default'
}

export const resolveGpuMemoryUsagePercent = (gpu: GpuEntry): number | undefined => {
  if (typeof gpu.memoryUsagePercent === 'number' && Number.isFinite(gpu.memoryUsagePercent)) {
    return gpu.memoryUsagePercent
  }
  if (gpu.memoryTotalMiB > 0) {
    return (gpu.memoryUsedMiB / gpu.memoryTotalMiB) * 100
  }
  return undefined
}

export const formatGpuMemoryFootprint = (gpu: GpuEntry): string => {
  const parts: string[] = []
  if (gpu.memoryTotalMiB > 0) {
    parts.push(`VRAM ${formatMiB(gpu.memoryUsedMiB)} / ${formatMiB(gpu.memoryTotalMiB)}`)
  } else if (gpu.memoryUsedMiB > 0) {
    parts.push(`VRAM ${formatMiB(gpu.memoryUsedMiB)} used`)
  }
  if ((gpu.sharedMemoryUsedMiB || 0) > 0) {
    parts.push(`shared ${formatMiB(gpu.sharedMemoryUsedMiB)}`)
  }
  return parts.join(' · ') || 'VRAM unavailable'
}

export const formatGpuCompactValue = (gpu: GpuEntry): string => {
  const parts = [`GPU ${formatPercent(gpu.utilizationPercent)}`]
  const memoryUsagePercent = resolveGpuMemoryUsagePercent(gpu)
  if (memoryUsagePercent !== undefined) {
    parts.push(`VRAM ${formatPercent(memoryUsagePercent)}`)
  } else if (
    typeof gpu.memoryUtilizationPercent === 'number' &&
    Number.isFinite(gpu.memoryUtilizationPercent)
  ) {
    parts.push(`MEM ${formatPercent(gpu.memoryUtilizationPercent)}`)
  }
  if (gpu.powerUsageWatts !== undefined) {
    parts.push(formatWatts(gpu.powerUsageWatts))
  }
  if (gpu.temperatureC !== undefined) {
    parts.push(`${gpu.temperatureC}°C`)
  }
  return parts.join(' · ')
}

export const resolveGpuPowerUsagePercent = (gpu: GpuEntry): number | undefined => {
  if (
    typeof gpu.powerUsageWatts === 'number' &&
    Number.isFinite(gpu.powerUsageWatts) &&
    typeof gpu.powerLimitWatts === 'number' &&
    Number.isFinite(gpu.powerLimitWatts) &&
    gpu.powerLimitWatts > 0
  ) {
    return (gpu.powerUsageWatts / gpu.powerLimitWatts) * 100
  }
  return undefined
}

export const formatGpuPowerFootprint = (gpu: GpuEntry): string => {
  if (gpu.powerUsageWatts === undefined) return '--'
  if (gpu.powerLimitWatts !== undefined && gpu.powerLimitWatts > 0) {
    return `${formatWatts(gpu.powerUsageWatts)} / ${formatWatts(gpu.powerLimitWatts)}`
  }
  return formatWatts(gpu.powerUsageWatts)
}

export const formatGpuSupplemental = (gpu: GpuEntry): string => {
  const parts = [
    gpu.powerState,
    gpu.memoryClockMHz !== undefined ? `MEMCLK ${formatMHz(gpu.memoryClockMHz)}` : null,
  ].filter((value): value is string => !!value)
  return parts.join(' · ')
}

export const resolveGpuMemoryTone = (percent: number | undefined): MeterTone => {
  if (percent === undefined) return 'default'
  if (percent >= 90) return 'danger'
  if (percent >= 75) return 'warn'
  return 'rx'
}

export const resolveGpuPowerTone = (percent: number | undefined): MeterTone => {
  if (percent === undefined) return 'default'
  if (percent >= 95) return 'danger'
  if (percent >= 80) return 'warn'
  return 'tx'
}
