import type { MonitorSnapshot } from '../../lib/ipcTypes'
import {
  resolveGpuDisplayName,
  resolveMonitorGpuEntries,
  resolveProcessDisplayName,
  type MonitorGpuEntry,
} from './monitorData'
import {
  clampPercent,
  formatBytes,
  formatBytesPerSec,
  formatGpuPowerFootprint,
  formatGpuSupplemental,
  formatMiB,
  formatPercent,
  resolveGpuMemoryTone,
  resolveGpuMemoryUsagePercent,
  resolveUsageTone,
  type MeterTone,
} from './monitorFormat'

type ProcessEntry = NonNullable<MonitorSnapshot['processes']>[number]
type NetworkEntry = NonNullable<MonitorSnapshot['network']>[number]
type SocketEntry = NonNullable<MonitorSnapshot['networkConnections']>[number]
type DiskEntry = NonNullable<MonitorSnapshot['disks']>[number]

export interface MonitorCoreEntry {
  index: number
  percent: number
}

/** Entry type behind every resource that can be opened in the detail view. */
export interface MonitorDetailEntryMap {
  processes: ProcessEntry
  cores: MonitorCoreEntry
  interfaces: NetworkEntry
  sockets: SocketEntry
  disks: DiskEntry
  gpus: MonitorGpuEntry
}

export type MonitorDetailResourceId = keyof MonitorDetailEntryMap

/** Display order of the resource switcher. */
export const MONITOR_DETAIL_RESOURCE_IDS: readonly MonitorDetailResourceId[] = [
  'processes',
  'cores',
  'interfaces',
  'sockets',
  'disks',
  'gpus',
]

export type MonitorSortDirection = 'asc' | 'desc'

export interface MonitorDetailSort {
  key: string
  direction: MonitorSortDirection
}

/** Text keys read as A→Z / Z→A, numeric keys as lowest / highest first. */
export type MonitorSortValueKind = 'text' | 'number'

export interface MonitorDetailSortOption {
  key: string
  label: string
  defaultDirection: MonitorSortDirection
  valueKind: MonitorSortValueKind
}

export interface MonitorDetailColumn {
  id: string
  label: string
}

export interface MonitorDetailMetric {
  id: string
  label: string
  value: string
  tone: MeterTone
}

export interface MonitorDetailRow {
  id: string
  title: string
  /** Full, untruncated description used as the row tooltip. */
  hint: string
  subtitle: string
  /** Same order and ids as the view's columns. */
  metrics: MonitorDetailMetric[]
  meter?: { percent: number; tone: MeterTone }
  /** Rows without current activity (idle interface, socket without connections). */
  idle: boolean
}

/**
 * Localized prose used inside rows (the `monitor.rowText` translations). Metric and column
 * abbreviations (CPU, MEM, PID, RX, ...) stay untranslated, like the rest of the panel.
 */
export interface MonitorDetailRowText {
  idle: string
  /** Receives a formatted percentage such as "42.0%". */
  trafficShare: (percent: string) => string
  /** Receives a formatted size such as "1.2 GB". */
  sharedMemory: (amount: string) => string
}

/** `list` renders one row per entry; `grid` packs small rows (per-core load) into columns. */
export type MonitorDetailPresentation = 'list' | 'grid'

/**
 * How much of the source a resource lists (keys of the `monitor.coverage` translations).
 * The collector caps two listings: processes are the busiest 16 by CPU and
 * sockets list listeners first, then the busiest (top 24). Other resources are complete.
 * Re-sorting or filtering in the view never widens that sample, so the UI states it.
 */
export type MonitorDetailCoverage = 'complete' | 'busiestByCpu' | 'listenersFirst'

export interface MonitorDetailView {
  resourceId: MonitorDetailResourceId
  presentation: MonitorDetailPresentation
  /** Header of the name column; its id is the sort key that orders rows by name. */
  titleColumn: MonitorDetailColumn
  columns: readonly MonitorDetailColumn[]
  sortOptions: readonly MonitorDetailSortOption[]
  /** Effective sort (an unknown requested key falls back to the resource default). */
  sort: MonitorDetailSort
  rows: MonitorDetailRow[]
  totalCount: number
  coverage: MonitorDetailCoverage
}

interface SortSpec<Entry> extends MonitorDetailSortOption {
  /** Ascending comparator; descending order negates it. */
  compare: (left: Entry, right: Entry) => number
}

interface ResourceSpec<Entry> {
  presentation: MonitorDetailPresentation
  coverage: MonitorDetailCoverage
  titleColumn: MonitorDetailColumn
  columns: readonly MonitorDetailColumn[]
  /** The first option is the default sort. */
  sortOptions: readonly SortSpec<Entry>[]
  /** Deterministic ascending order for entries the active comparator treats as equal. */
  tieBreak: (left: Entry, right: Entry) => number
  selectEntries: (snapshot: MonitorSnapshot) => readonly Entry[]
  searchText: (entry: Entry) => string
  /** Receives every entry of the resource so rows can describe relative values (shares). */
  createRowMapper: (
    allEntries: readonly Entry[],
    text: MonitorDetailRowText
  ) => (entry: Entry) => MonitorDetailRow
}

const compareNumbers = (left: number | undefined, right: number | undefined): number =>
  (Number.isFinite(left) ? Number(left) : 0) - (Number.isFinite(right) ? Number(right) : 0)

const compareText = (left: string | undefined, right: string | undefined): number =>
  (left || '').localeCompare(right || '', undefined, { numeric: true, sensitivity: 'base' })

const metric = (
  id: string,
  label: string,
  value: string,
  tone: MeterTone = 'default'
): MonitorDetailMetric => ({ id, label, value, tone })

const joinParts = (parts: ReadonlyArray<string | undefined | null | false>): string =>
  parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' · ')

const formatSocketEndpoint = (entry: SocketEntry): string =>
  `${entry.localAddress}:${entry.localPort ?? '*'}`

const interfaceTraffic = (entry: NetworkEntry): number =>
  (Number.isFinite(entry.rxBytesPerSec) ? entry.rxBytesPerSec : 0) +
  (Number.isFinite(entry.txBytesPerSec) ? entry.txBytesPerSec : 0)

const PROCESS_SPEC: ResourceSpec<ProcessEntry> = {
  presentation: 'list',
  coverage: 'busiestByCpu',
  titleColumn: { id: 'name', label: 'PROCESS' },
  columns: [
    { id: 'cpu', label: 'CPU' },
    { id: 'memory', label: 'MEM' },
  ],
  sortOptions: [
    {
      key: 'cpu',
      label: 'CPU',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.cpuPercent, right.cpuPercent),
    },
    {
      key: 'memory',
      label: 'MEM',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.memoryBytes, right.memoryBytes),
    },
    {
      key: 'name',
      label: 'NAME',
      defaultDirection: 'asc',
      valueKind: 'text',
      compare: (left, right) =>
        compareText(resolveProcessDisplayName(left), resolveProcessDisplayName(right)),
    },
    {
      key: 'pid',
      label: 'PID',
      defaultDirection: 'asc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.pid, right.pid),
    },
  ],
  tieBreak: (left, right) => compareNumbers(left.pid, right.pid),
  selectEntries: (snapshot) => snapshot.processes || [],
  searchText: (entry) =>
    [resolveProcessDisplayName(entry), entry.name, entry.command, entry.user, String(entry.pid)].join(
      ' '
    ),
  createRowMapper: () => (entry) => {
    const title = resolveProcessDisplayName(entry)
    const command = entry.command?.trim()
    return {
      id: `pid-${entry.pid}`,
      title,
      hint: command || entry.name || title,
      subtitle: joinParts([`PID ${entry.pid}`, entry.user, command !== title && command]),
      metrics: [
        metric('cpu', 'CPU', formatPercent(entry.cpuPercent)),
        metric('memory', 'MEM', formatBytes(entry.memoryBytes)),
      ],
      idle: false,
    }
  },
}

const formatCoreLabel = (index: number): string => `CPU${String(index).padStart(2, '0')}`

const CORE_SPEC: ResourceSpec<MonitorCoreEntry> = {
  presentation: 'grid',
  coverage: 'complete',
  titleColumn: { id: 'index', label: 'CORE' },
  columns: [{ id: 'load', label: 'LOAD' }],
  sortOptions: [
    {
      key: 'index',
      label: 'CORE',
      defaultDirection: 'asc',
      valueKind: 'number',
      compare: (left, right) => left.index - right.index,
    },
    {
      key: 'load',
      label: 'LOAD',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.percent, right.percent),
    },
  ],
  tieBreak: (left, right) => left.index - right.index,
  selectEntries: (snapshot) =>
    (snapshot.cpu?.corePercents || []).map((percent: number, index: number) => ({ index, percent })),
  searchText: (entry) => `${formatCoreLabel(entry.index)} cpu${entry.index}`,
  createRowMapper: () => (entry) => ({
    id: `core-${entry.index}`,
    title: formatCoreLabel(entry.index),
    hint: `${formatCoreLabel(entry.index)} ${formatPercent(entry.percent)}`,
    subtitle: '',
    metrics: [metric('load', 'LOAD', formatPercent(entry.percent), resolveUsageTone(entry.percent))],
    meter: { percent: clampPercent(entry.percent), tone: resolveUsageTone(entry.percent) },
    idle: false,
  }),
}

const INTERFACE_SPEC: ResourceSpec<NetworkEntry> = {
  presentation: 'list',
  coverage: 'complete',
  titleColumn: { id: 'name', label: 'INTERFACE' },
  columns: [
    { id: 'rx', label: 'RX' },
    { id: 'tx', label: 'TX' },
  ],
  sortOptions: [
    {
      key: 'total',
      label: 'TOTAL',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => interfaceTraffic(left) - interfaceTraffic(right),
    },
    {
      key: 'rx',
      label: 'RX',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.rxBytesPerSec, right.rxBytesPerSec),
    },
    {
      key: 'tx',
      label: 'TX',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.txBytesPerSec, right.txBytesPerSec),
    },
    {
      key: 'name',
      label: 'NAME',
      defaultDirection: 'asc',
      valueKind: 'text',
      compare: (left, right) => compareText(left.interface, right.interface),
    },
  ],
  tieBreak: (left, right) => compareText(left.interface, right.interface),
  selectEntries: (snapshot) => snapshot.network || [],
  searchText: (entry) => entry.interface,
  createRowMapper: (allEntries, text) => {
    const totalTraffic = allEntries.reduce((sum, entry) => sum + interfaceTraffic(entry), 0)
    return (entry) => {
      const traffic = interfaceTraffic(entry)
      const share = totalTraffic > 0 ? (traffic / totalTraffic) * 100 : 0
      return {
        id: `iface-${entry.interface}`,
        title: entry.interface,
        hint: entry.interface,
        subtitle: traffic > 0 ? text.trafficShare(formatPercent(share)) : text.idle,
        metrics: [
          metric('rx', 'RX', `↓ ${formatBytesPerSec(entry.rxBytesPerSec)}`, 'rx'),
          metric('tx', 'TX', `↑ ${formatBytesPerSec(entry.txBytesPerSec)}`, 'tx'),
        ],
        idle: traffic <= 0,
      }
    }
  },
}

const SOCKET_SPEC: ResourceSpec<SocketEntry> = {
  presentation: 'list',
  coverage: 'listenersFirst',
  titleColumn: { id: 'process', label: 'PROCESS' },
  columns: [
    { id: 'connections', label: 'CONN' },
    { id: 'hosts', label: 'HOSTS' },
  ],
  sortOptions: [
    {
      key: 'connections',
      label: 'CONN',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) =>
        left.connectionCount - right.connectionCount ||
        left.remoteHostCount - right.remoteHostCount,
    },
    {
      key: 'hosts',
      label: 'HOSTS',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) =>
        left.remoteHostCount - right.remoteHostCount ||
        left.connectionCount - right.connectionCount,
    },
    {
      key: 'port',
      label: 'PORT',
      defaultDirection: 'asc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.localPort, right.localPort),
    },
    {
      key: 'process',
      label: 'PROC',
      defaultDirection: 'asc',
      valueKind: 'text',
      compare: (left, right) => compareText(left.processName, right.processName),
    },
  ],
  tieBreak: (left, right) =>
    compareText(left.protocol, right.protocol) ||
    compareNumbers(left.localPort, right.localPort) ||
    compareText(left.localAddress, right.localAddress) ||
    compareNumbers(left.pid, right.pid),
  selectEntries: (snapshot) => snapshot.networkConnections || [],
  searchText: (entry) =>
    [
      entry.processName,
      entry.protocol,
      formatSocketEndpoint(entry),
      entry.state,
      entry.user,
      entry.pid === undefined ? '' : String(entry.pid),
    ].join(' '),
  createRowMapper: () => (entry) => {
    const endpoint = `${entry.protocol.toUpperCase()} ${formatSocketEndpoint(entry)}`
    return {
      id: `socket-${entry.protocol}-${entry.pid ?? 'na'}-${entry.localAddress}-${entry.localPort ?? 'na'}`,
      title: entry.processName || formatSocketEndpoint(entry),
      hint: joinParts([entry.processName, endpoint, entry.state, entry.user]),
      subtitle: joinParts([
        endpoint,
        entry.state,
        entry.pid === undefined ? undefined : `PID ${entry.pid}`,
      ]),
      metrics: [
        metric('connections', 'CONN', String(entry.connectionCount)),
        metric('hosts', 'HOSTS', String(entry.remoteHostCount)),
      ],
      idle: entry.connectionCount <= 0,
    }
  },
}

const DISK_SPEC: ResourceSpec<DiskEntry> = {
  presentation: 'list',
  coverage: 'complete',
  titleColumn: { id: 'mount', label: 'MOUNT' },
  columns: [
    { id: 'usage', label: 'USE' },
    { id: 'free', label: 'FREE' },
    { id: 'used', label: 'USED' },
    { id: 'size', label: 'SIZE' },
  ],
  sortOptions: [
    {
      key: 'usage',
      label: 'USE',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.usagePercent, right.usagePercent),
    },
    {
      key: 'free',
      label: 'FREE',
      defaultDirection: 'asc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.availableBytes, right.availableBytes),
    },
    {
      key: 'used',
      label: 'USED',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.usedBytes, right.usedBytes),
    },
    {
      key: 'size',
      label: 'SIZE',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.totalBytes, right.totalBytes),
    },
    {
      key: 'mount',
      label: 'MOUNT',
      defaultDirection: 'asc',
      valueKind: 'text',
      compare: (left, right) => compareText(left.mountPoint, right.mountPoint),
    },
  ],
  tieBreak: (left, right) =>
    compareText(left.mountPoint, right.mountPoint) || compareText(left.filesystem, right.filesystem),
  selectEntries: (snapshot) => snapshot.disks || [],
  searchText: (entry) => `${entry.mountPoint} ${entry.filesystem}`,
  createRowMapper: () => (entry) => {
    const tone = resolveUsageTone(entry.usagePercent)
    return {
      id: `disk-${entry.filesystem}-${entry.mountPoint}`,
      title: entry.mountPoint,
      hint: `${entry.mountPoint} · ${entry.filesystem}`,
      subtitle: entry.filesystem,
      metrics: [
        metric('usage', 'USE', formatPercent(entry.usagePercent), tone),
        metric('free', 'FREE', formatBytes(entry.availableBytes)),
        metric('used', 'USED', formatBytes(entry.usedBytes)),
        metric('size', 'SIZE', formatBytes(entry.totalBytes)),
      ],
      meter: { percent: clampPercent(entry.usagePercent), tone },
      idle: false,
    }
  },
}

const GPU_SPEC: ResourceSpec<MonitorGpuEntry> = {
  presentation: 'list',
  coverage: 'complete',
  titleColumn: { id: 'name', label: 'DEVICE' },
  columns: [
    { id: 'load', label: 'LOAD' },
    { id: 'vram', label: 'VRAM' },
    { id: 'memory', label: 'USED' },
    { id: 'power', label: 'POWER' },
    { id: 'temperature', label: 'TEMP' },
  ],
  sortOptions: [
    {
      key: 'load',
      label: 'LOAD',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.utilizationPercent, right.utilizationPercent),
    },
    {
      key: 'vram',
      label: 'VRAM',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) =>
        compareNumbers(resolveGpuMemoryUsagePercent(left), resolveGpuMemoryUsagePercent(right)),
    },
    {
      key: 'memory',
      label: 'USED',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.memoryUsedMiB, right.memoryUsedMiB),
    },
    {
      key: 'power',
      label: 'POWER',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.powerUsageWatts, right.powerUsageWatts),
    },
    {
      key: 'temperature',
      label: 'TEMP',
      defaultDirection: 'desc',
      valueKind: 'number',
      compare: (left, right) => compareNumbers(left.temperatureC, right.temperatureC),
    },
    {
      key: 'name',
      label: 'NAME',
      defaultDirection: 'asc',
      valueKind: 'text',
      compare: (left, right) =>
        compareText(resolveGpuDisplayName(left), resolveGpuDisplayName(right)),
    },
  ],
  tieBreak: (left, right) => left.position - right.position,
  selectEntries: (snapshot) => resolveMonitorGpuEntries(snapshot.gpus),
  searchText: (entry) => `${resolveGpuDisplayName(entry)} ${entry.powerState || ''}`,
  createRowMapper: (_allEntries, text) => (entry) => {
    const memoryPercent = resolveGpuMemoryUsagePercent(entry)
    const memoryFootprint =
      entry.memoryTotalMiB > 0
        ? `${formatMiB(entry.memoryUsedMiB)} / ${formatMiB(entry.memoryTotalMiB)}`
        : entry.memoryUsedMiB > 0
          ? formatMiB(entry.memoryUsedMiB)
          : '--'
    const sharedMemory =
      (entry.sharedMemoryUsedMiB || 0) > 0
        ? text.sharedMemory(formatMiB(entry.sharedMemoryUsedMiB))
        : null
    return {
      id: `gpu-${entry.position}`,
      title: resolveGpuDisplayName(entry),
      hint: resolveGpuDisplayName(entry),
      subtitle: joinParts([formatGpuSupplemental(entry), sharedMemory]),
      metrics: [
        metric('load', 'LOAD', formatPercent(entry.utilizationPercent), 'warn'),
        metric('vram', 'VRAM', formatPercent(memoryPercent), resolveGpuMemoryTone(memoryPercent)),
        metric('memory', 'USED', memoryFootprint),
        metric('power', 'POWER', formatGpuPowerFootprint(entry)),
        metric(
          'temperature',
          'TEMP',
          entry.temperatureC === undefined ? '--' : `${entry.temperatureC}°C`
        ),
      ],
      meter: { percent: clampPercent(entry.utilizationPercent), tone: 'warn' },
      idle: false,
    }
  },
}

const RESOURCE_SPECS: { [K in MonitorDetailResourceId]: ResourceSpec<MonitorDetailEntryMap[K]> } = {
  processes: PROCESS_SPEC,
  cores: CORE_SPEC,
  interfaces: INTERFACE_SPEC,
  sockets: SOCKET_SPEC,
  disks: DISK_SPEC,
  gpus: GPU_SPEC,
}

const resolveSortSpec = <Entry>(spec: ResourceSpec<Entry>, key: string | undefined): SortSpec<Entry> =>
  spec.sortOptions.find((option) => option.key === key) || spec.sortOptions[0]

/**
 * Returns the sort for `key` (or the resource default) in its natural direction:
 * metrics descend (largest first), names and identifiers ascend.
 */
export const getMonitorDetailDefaultSort = <K extends MonitorDetailResourceId>(
  resourceId: K,
  key?: string
): MonitorDetailSort => {
  const spec: ResourceSpec<MonitorDetailEntryMap[K]> = RESOURCE_SPECS[resourceId]
  const option = resolveSortSpec(spec, key)
  return { key: option.key, direction: option.defaultDirection }
}

/** Selecting the active key flips the direction; another key starts in its natural direction. */
export const resolveNextMonitorDetailSort = (
  resourceId: MonitorDetailResourceId,
  current: MonitorDetailSort,
  key: string
): MonitorDetailSort => {
  const next = getMonitorDetailDefaultSort(resourceId, key)
  if (next.key !== current.key) {
    return next
  }
  return { key: next.key, direction: current.direction === 'desc' ? 'asc' : 'desc' }
}

export const getMonitorDetailCoverage = <K extends MonitorDetailResourceId>(
  resourceId: K
): MonitorDetailCoverage => {
  const spec: ResourceSpec<MonitorDetailEntryMap[K]> = RESOURCE_SPECS[resourceId]
  return spec.coverage
}

/** Translation key (`monitor.sortOrder`) that describes a sort direction for its kind of value. */
export type MonitorSortOrderKey = 'textAsc' | 'textDesc' | 'numberAsc' | 'numberDesc'

export const resolveMonitorSortOrderKey = (
  valueKind: MonitorSortValueKind,
  direction: MonitorSortDirection
): MonitorSortOrderKey =>
  valueKind === 'text'
    ? direction === 'asc'
      ? 'textAsc'
      : 'textDesc'
    : direction === 'asc'
      ? 'numberAsc'
      : 'numberDesc'

/** Sorts entries the same way the detail view does (used by the overview previews). */
export const sortMonitorEntries = <K extends MonitorDetailResourceId>(
  resourceId: K,
  entries: readonly MonitorDetailEntryMap[K][] | null | undefined,
  sort: MonitorDetailSort = getMonitorDetailDefaultSort(resourceId)
): MonitorDetailEntryMap[K][] => {
  const spec: ResourceSpec<MonitorDetailEntryMap[K]> = RESOURCE_SPECS[resourceId]
  const option = resolveSortSpec(spec, sort.key)
  const factor = sort.direction === 'asc' ? 1 : -1
  return [...(entries || [])].sort(
    (left, right) => option.compare(left, right) * factor || spec.tieBreak(left, right)
  )
}

/**
 * Stacked rows emphasise their first metric, so the metric the rows are sorted by moves to
 * the front; the remaining metrics keep their column order.
 */
export const prioritizeSortedMetric = (
  metrics: readonly MonitorDetailMetric[],
  sortKey: string
): MonitorDetailMetric[] => {
  const sortedIndex = metrics.findIndex((entry) => entry.id === sortKey)
  if (sortedIndex <= 0) {
    return [...metrics]
  }
  return [metrics[sortedIndex], ...metrics.slice(0, sortedIndex), ...metrics.slice(sortedIndex + 1)]
}

/** Lower-cased, whitespace-separated filter terms; every term must match a row. */
export const parseMonitorDetailQuery = (query: string): string[] =>
  query
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)

export const resolveMonitorDetailResourceCounts = (
  snapshot: MonitorSnapshot | null | undefined
): Record<MonitorDetailResourceId, number> => ({
  processes: snapshot ? PROCESS_SPEC.selectEntries(snapshot).length : 0,
  cores: snapshot ? CORE_SPEC.selectEntries(snapshot).length : 0,
  interfaces: snapshot ? INTERFACE_SPEC.selectEntries(snapshot).length : 0,
  sockets: snapshot ? SOCKET_SPEC.selectEntries(snapshot).length : 0,
  disks: snapshot ? DISK_SPEC.selectEntries(snapshot).length : 0,
  gpus: snapshot ? GPU_SPEC.selectEntries(snapshot).length : 0,
})

const ensureUniqueRowIds = (rows: MonitorDetailRow[]): MonitorDetailRow[] => {
  const seen = new Map<string, number>()
  return rows.map((row) => {
    const occurrence = seen.get(row.id) || 0
    seen.set(row.id, occurrence + 1)
    return occurrence === 0 ? row : { ...row, id: `${row.id}#${occurrence}` }
  })
}

/** A missing snapshot (source not reported yet) yields the resource's empty view. */
export const buildMonitorDetailView = <K extends MonitorDetailResourceId>(
  snapshot: MonitorSnapshot | null,
  resourceId: K,
  sort: MonitorDetailSort,
  query: string,
  text: MonitorDetailRowText
): MonitorDetailView => {
  const spec: ResourceSpec<MonitorDetailEntryMap[K]> = RESOURCE_SPECS[resourceId]
  const option = resolveSortSpec(spec, sort.key)
  const effectiveSort: MonitorDetailSort = {
    key: option.key,
    direction: option.key === sort.key ? sort.direction : option.defaultDirection,
  }
  const entries = snapshot ? spec.selectEntries(snapshot) : []
  const terms = parseMonitorDetailQuery(query)
  const matching =
    terms.length === 0
      ? entries
      : entries.filter((entry) => {
          const haystack = spec.searchText(entry).toLowerCase()
          return terms.every((term) => haystack.includes(term))
        })
  const toRow = spec.createRowMapper(entries, text)

  return {
    resourceId,
    presentation: spec.presentation,
    titleColumn: spec.titleColumn,
    columns: spec.columns,
    sortOptions: spec.sortOptions.map(({ key, label, defaultDirection, valueKind }) => ({
      key,
      label,
      defaultDirection,
      valueKind,
    })),
    sort: effectiveSort,
    rows: ensureUniqueRowIds(sortMonitorEntries(resourceId, matching, effectiveSort).map(toRow)),
    totalCount: entries.length,
    coverage: spec.coverage,
  }
}

/**
 * What Escape does inside the detail view, one level at a time: clear a typed filter, close
 * a filter row opened from the search toggle, then leave the view. A filter row flag left
 * over from a narrower layout is ignored once the filter field is always shown.
 */
export type MonitorDetailEscapeAction = 'clear-query' | 'close-filter' | 'back'

export const resolveMonitorDetailEscapeAction = (state: {
  query: string
  filterMode: MonitorDetailFilterMode
  filterRowOpen: boolean
}): MonitorDetailEscapeAction => {
  if (state.query.length > 0) {
    return 'clear-query'
  }
  if (state.filterMode === 'toggle' && state.filterRowOpen) {
    return 'close-filter'
  }
  return 'back'
}

/**
 * Where focus belongs once the filter text is cleared. The field stays when it is always
 * shown or its row was opened explicitly; a field that was only visible because it held
 * text disappears, so focus moves to the search toggle that reopens it.
 */
export const resolveMonitorFilterFocusAfterClear = (state: {
  filterMode: MonitorDetailFilterMode
  filterRowOpen: boolean
}): 'filter-field' | 'filter-toggle' =>
  state.filterMode === 'inline' || state.filterRowOpen ? 'filter-field' : 'filter-toggle'

/** A focus move requested by the user's own navigation between overview and detail. */
export type MonitorNavigationFocusRequest =
  | { target: 'detail' }
  | { target: 'overview'; entryKey: string }

/**
 * Next step for a pending navigation focus request:
 * - `wait`: nothing pending.
 * - `focus-detail` / `restore-overview`: the target is mounted; move focus and consume.
 * - `hold-on-status`: the overview cannot render yet (source reconnecting or not reported);
 *   park focus on the status message and keep the request until the overview appears.
 * - `discard`: the request no longer applies, or the user has moved focus elsewhere in the
 *   app; consume it without moving focus.
 */
export type MonitorNavigationFocusStep =
  | 'wait'
  | 'focus-detail'
  | 'hold-on-status'
  | 'restore-overview'
  | 'discard'

export const resolveMonitorNavigationFocusStep = (state: {
  request: MonitorNavigationFocusRequest | null
  detailOpen: boolean
  overviewRendered: boolean
  /** Focus sits on <body> (its element unmounted) or inside this monitor panel. */
  focusIsFree: boolean
}): MonitorNavigationFocusStep => {
  if (!state.request) {
    return 'wait'
  }
  if (state.request.target === 'detail') {
    return state.detailOpen ? 'focus-detail' : 'discard'
  }
  if (state.detailOpen || !state.focusIsFree) {
    return 'discard'
  }
  return state.overviewRendered ? 'restore-overview' : 'hold-on-status'
}

export type MonitorDetailNavigationMode = 'tabs' | 'select'
export type MonitorDetailFilterMode = 'inline' | 'toggle'
export type MonitorDetailRowLayout = 'table' | 'stacked' | 'compact'

export interface MonitorDetailLayout {
  /** Resource switcher: a tab strip when every resource fits, otherwise a dropdown. */
  navigation: MonitorDetailNavigationMode
  /** Filter field always visible, or behind a search toggle on cramped panels. */
  filter: MonitorDetailFilterMode
  /**
   * `table`: aligned metric columns; `stacked`: name on the left with metrics stacked on
   * the right; `compact`: full-width name followed by an inline metric line.
   */
  rows: MonitorDetailRowLayout
  /** Show the "Overview" text next to the back arrow. */
  showBackLabel: boolean
}

const TABS_MIN_WIDTH = 560
const INLINE_FILTER_MIN_WIDTH = 360
const INLINE_FILTER_MIN_HEIGHT = 240
const BACK_LABEL_MIN_WIDTH = 300
/** Below this width a right-hand metric column would squeeze names to a few characters. */
const STACKED_ROWS_MIN_WIDTH = 250
/** Room for a readable name column before metric columns are added. */
const TABLE_NAME_COLUMN_WIDTH = 240
const TABLE_METRIC_COLUMN_WIDTH = 76

export const resolveMonitorDetailLayout = (
  width: number,
  height: number,
  metricCount: number
): MonitorDetailLayout => {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 0
  const safeMetricCount = Number.isFinite(metricCount) ? Math.max(1, Math.floor(metricCount)) : 1
  const tableMinWidth = TABLE_NAME_COLUMN_WIDTH + safeMetricCount * TABLE_METRIC_COLUMN_WIDTH
  const rows: MonitorDetailRowLayout =
    safeWidth >= tableMinWidth
      ? 'table'
      : safeWidth >= STACKED_ROWS_MIN_WIDTH
        ? 'stacked'
        : 'compact'

  return {
    navigation: safeWidth >= TABS_MIN_WIDTH ? 'tabs' : 'select',
    filter:
      safeWidth >= INLINE_FILTER_MIN_WIDTH && safeHeight >= INLINE_FILTER_MIN_HEIGHT
        ? 'inline'
        : 'toggle',
    rows,
    showBackLabel: safeWidth >= BACK_LABEL_MIN_WIDTH,
  }
}
