import { en } from '../../translations/en'
import { resolveGpuDisplayName, resolveMonitorGpuEntries } from './monitorData'
import { zh } from '../../translations/zh'
import {
  MONITOR_DETAIL_RESOURCE_IDS,
  buildMonitorDetailView,
  getMonitorDetailCoverage,
  getMonitorDetailDefaultSort,
  parseMonitorDetailQuery,
  prioritizeSortedMetric,
  resolveMonitorDetailEscapeAction,
  resolveMonitorFilterFocusAfterClear,
  resolveMonitorNavigationFocusStep,
  resolveMonitorSortOrderKey,
  resolveMonitorDetailLayout,
  resolveMonitorDetailResourceCounts,
  resolveNextMonitorDetailSort,
  sortMonitorEntries,
} from './monitorDetail'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const assertDeepEqual = (actual: unknown, expected: unknown, message: string): void => {
  const actualJson = JSON.stringify(actual)
  const expectedJson = JSON.stringify(expected)
  if (actualJson !== expectedJson) {
    throw new Error(`${message}. expected=${expectedJson} actual=${actualJson}`)
  }
}

const assert = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new Error(`ASSERT FAILED: ${message}`)
  }
}

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const GB = 1024 ** 3

const snapshot = {
  timestamp: 1,
  terminalId: 'term-a',
  system: { connectionType: 'ssh', platform: 'linux' },
  cpu: { usagePercent: 40, corePercents: [12, 97.5, 40, 0] },
  processes: [
    { pid: 300, name: 'node', user: 'app', cpuPercent: 12.5, memoryBytes: 900 * 1024 ** 2, command: 'node server.js' },
    { pid: 12, name: 'sshd', user: 'root', cpuPercent: 0.4, memoryBytes: 8 * 1024 ** 2, command: '/usr/sbin/sshd -D' },
    { pid: 7, name: 'postgres', user: 'postgres', cpuPercent: 55, memoryBytes: 120 * 1024 ** 2, command: 'postgres: writer' },
    { pid: 44, name: 'Xorg', user: 'root', cpuPercent: 12.5, memoryBytes: 64 * 1024 ** 2 },
  ],
  network: [
    { interface: 'lo', rxBytesPerSec: 0, txBytesPerSec: 0 },
    { interface: 'eth0', rxBytesPerSec: 3000, txBytesPerSec: 1000 },
    { interface: 'docker0', rxBytesPerSec: 0, txBytesPerSec: 0 },
    { interface: 'wg0', rxBytesPerSec: 500, txBytesPerSec: 3500 },
  ],
  networkConnections: [
    { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 22, state: 'LISTEN', isListening: true, pid: 12, processName: 'sshd', remoteHostCount: 2, connectionCount: 3 },
    { protocol: 'tcp', localAddress: '127.0.0.1', localPort: 5432, state: 'LISTEN', isListening: true, pid: 7, processName: 'postgres', remoteHostCount: 1, connectionCount: 9 },
    { protocol: 'udp', localAddress: '*', state: 'LISTEN', isListening: true, pid: 99, processName: 'avahi', remoteHostCount: 0, connectionCount: 0 },
    { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 22, state: 'LISTEN', isListening: true, pid: 12, processName: 'sshd', remoteHostCount: 5, connectionCount: 3 },
  ],
  disks: [
    { mountPoint: '/', filesystem: '/dev/root', totalBytes: 47.4 * GB, usedBytes: 28.3 * GB, availableBytes: 19.1 * GB, usagePercent: 59.7 },
    { mountPoint: '/boot', filesystem: '/dev/nvme0n1p16', totalBytes: 0.86 * GB, usedBytes: 0.2 * GB, availableBytes: 0.66 * GB, usagePercent: 22.9 },
    { mountPoint: '/srv/data', filesystem: '/dev/nvme1n1', totalBytes: 100 * GB, usedBytes: 91 * GB, availableBytes: 9 * GB, usagePercent: 91 },
  ],
  gpus: [
    { name: 'RTX A', utilizationPercent: 10, memoryUsedMiB: 1000, memoryTotalMiB: 8000 },
    { name: 'RTX B', utilizationPercent: 80, memoryUsedMiB: 7600, memoryTotalMiB: 8000, temperatureC: 70, powerUsageWatts: 200, powerLimitWatts: 250 },
  ],
} as any

const titles = (view: { rows: Array<{ title: string }> }): string[] => view.rows.map((row) => row.title)

/** Builds a view with the English row prose unless a test passes another language. */
const build = (
  source: Parameters<typeof buildMonitorDetailView>[0],
  resourceId: Parameters<typeof buildMonitorDetailView>[1],
  sort: Parameters<typeof buildMonitorDetailView>[2],
  query: string,
  text = en.monitor.rowText
) => buildMonitorDetailView(source, resourceId, sort, query, text)

runCase('resource counts reflect every detail resource and tolerate missing snapshots', () => {
  assertDeepEqual(
    resolveMonitorDetailResourceCounts(snapshot),
    { processes: 4, cores: 4, interfaces: 4, sockets: 4, disks: 3, gpus: 2 },
    'counts should come from the snapshot collections'
  )
  const empty = resolveMonitorDetailResourceCounts(null)
  for (const resourceId of MONITOR_DETAIL_RESOURCE_IDS) {
    assertEqual(empty[resourceId], 0, `missing snapshot should count zero ${resourceId}`)
  }
  assertEqual(
    resolveMonitorDetailResourceCounts({ timestamp: 1, terminalId: 'x' } as any).cores,
    0,
    'a snapshot without per-core data should not offer the cores view'
  )
})

runCase('default sorts use natural directions: metrics descend, names ascend', () => {
  assertDeepEqual(getMonitorDetailDefaultSort('processes'), { key: 'cpu', direction: 'desc' }, 'processes default')
  assertDeepEqual(getMonitorDetailDefaultSort('processes', 'memory'), { key: 'memory', direction: 'desc' }, 'memory entry')
  assertDeepEqual(getMonitorDetailDefaultSort('processes', 'name'), { key: 'name', direction: 'asc' }, 'name sort')
  assertDeepEqual(getMonitorDetailDefaultSort('cores'), { key: 'index', direction: 'asc' }, 'cores keep core order')
  assertDeepEqual(getMonitorDetailDefaultSort('disks', 'free'), { key: 'free', direction: 'asc' }, 'least free first')
  assertDeepEqual(
    getMonitorDetailDefaultSort('disks', 'not-a-key'),
    { key: 'usage', direction: 'desc' },
    'unknown keys fall back to the resource default'
  )
})

runCase('selecting the active sort key flips direction, another key resets to its natural direction', () => {
  const cpuDesc = getMonitorDetailDefaultSort('processes')
  const cpuAsc = resolveNextMonitorDetailSort('processes', cpuDesc, 'cpu')
  assertDeepEqual(cpuAsc, { key: 'cpu', direction: 'asc' }, 'same key flips')
  assertDeepEqual(
    resolveNextMonitorDetailSort('processes', cpuAsc, 'cpu'),
    { key: 'cpu', direction: 'desc' },
    'flipping twice restores the direction'
  )
  assertDeepEqual(
    resolveNextMonitorDetailSort('processes', cpuAsc, 'pid'),
    { key: 'pid', direction: 'asc' },
    'a new key starts in its own natural direction'
  )
})

runCase('process view sorts by the requested metric with a deterministic pid tie-break', () => {
  const byCpu = build(snapshot, 'processes', { key: 'cpu', direction: 'desc' }, '')
  assertDeepEqual(titles(byCpu), ['postgres', 'Xorg', 'node', 'sshd'], 'equal cpu values fall back to pid order')
  const byMemory = build(snapshot, 'processes', { key: 'memory', direction: 'desc' }, '')
  assertDeepEqual(titles(byMemory), ['node', 'postgres', 'Xorg', 'sshd'], 'memory sort')
  const byNameDesc = build(snapshot, 'processes', { key: 'name', direction: 'desc' }, '')
  assertDeepEqual(titles(byNameDesc), ['Xorg', 'sshd', 'postgres', 'node'], 'case-insensitive name sort descending')
  assertEqual(byCpu.totalCount, 4, 'total count reports every process')
  assertDeepEqual(
    byCpu.columns.map((column) => column.id),
    byCpu.rows[0].metrics.map((entry) => entry.id),
    'row metrics follow the column order'
  )
})

runCase('process rows keep pid, user and the full command line readable', () => {
  const view = build(snapshot, 'processes', { key: 'pid', direction: 'asc' }, '')
  const sshd = view.rows.find((row) => row.title === 'sshd')!
  assertEqual(sshd.subtitle, 'PID 12 · root · /usr/sbin/sshd -D', 'subtitle lists pid, user and command')
  assertEqual(sshd.hint, '/usr/sbin/sshd -D', 'tooltip carries the full command line')
  assertEqual(sshd.metrics[0].value, '0.4%', 'cpu metric')
  assertEqual(sshd.metrics[1].value, '8.0 MB', 'memory metric')
  const xorg = view.rows.find((row) => row.title === 'Xorg')!
  assertEqual(xorg.subtitle, 'PID 44 · root', 'missing command does not leave a dangling separator')
})

runCase('filter matches every whitespace-separated term case-insensitively across row fields', () => {
  assertDeepEqual(parseMonitorDetailQuery('  Root   SSHD '), ['root', 'sshd'], 'query terms are normalized')
  const byUser = build(snapshot, 'processes', getMonitorDetailDefaultSort('processes'), 'ROOT')
  assertDeepEqual(titles(byUser), ['Xorg', 'sshd'], 'user matches')
  const byTwoTerms = build(snapshot, 'processes', getMonitorDetailDefaultSort('processes'), 'root sshd')
  assertDeepEqual(titles(byTwoTerms), ['sshd'], 'all terms must match')
  const byPid = build(snapshot, 'processes', getMonitorDetailDefaultSort('processes'), '300')
  assertDeepEqual(titles(byPid), ['node'], 'pid matches')
  const none = build(snapshot, 'processes', getMonitorDetailDefaultSort('processes'), 'nothing-here')
  assertEqual(none.rows.length, 0, 'unmatched filters return no rows')
  assertEqual(none.totalCount, 4, 'filtering keeps the unfiltered total')
})

runCase('interface rows describe traffic share against all interfaces and mark idle ones', () => {
  const filtered = build(snapshot, 'interfaces', getMonitorDetailDefaultSort('interfaces'), 'eth')
  assertEqual(filtered.rows.length, 1, 'filter keeps eth0 only')
  assertEqual(filtered.rows[0].subtitle, '50.0% of traffic', 'share uses the unfiltered total traffic')
  const all = build(snapshot, 'interfaces', getMonitorDetailDefaultSort('interfaces'), '')
  assertDeepEqual(titles(all), ['eth0', 'wg0', 'docker0', 'lo'], 'total traffic desc, idle interfaces by name')
  assertDeepEqual(all.rows.map((row) => row.idle), [false, false, true, true], 'zero traffic rows are idle')
  assertEqual(all.rows[0].metrics[0].value, '↓ 2.9 KB/s', 'rx metric carries its direction')
  assertEqual(all.rows[0].metrics[0].tone, 'rx', 'rx tone')
  assertEqual(all.rows[3].subtitle, 'idle', 'idle subtitle')
  const byTx = build(snapshot, 'interfaces', { key: 'tx', direction: 'desc' }, '')
  assertEqual(byTx.rows[0].title, 'wg0', 'tx sort')
})

runCase('row prose comes from the translations while metric abbreviations stay fixed', () => {
  const zhView = build(snapshot, 'interfaces', getMonitorDetailDefaultSort('interfaces'), '', zh.monitor.rowText)
  assertEqual(zhView.rows[0].subtitle, '占流量 50.0%', 'traffic share is localized')
  assertEqual(zhView.rows[3].subtitle, '空闲', 'idle is localized')
  assertEqual(zhView.rows[0].metrics[0].label, 'RX', 'metric abbreviations are not translated')
  const sharedGpu = {
    ...snapshot,
    gpus: [{ name: 'iGPU', utilizationPercent: 5, memoryUsedMiB: 0, memoryTotalMiB: 0, sharedMemoryUsedMiB: 1024, powerState: 'P8' }],
  }
  assertEqual(
    build(sharedGpu, 'gpus', getMonitorDetailDefaultSort('gpus'), '').rows[0].subtitle,
    'P8 · shared 1.0 GB',
    'english shared-memory prose'
  )
  assertEqual(
    build(sharedGpu, 'gpus', getMonitorDetailDefaultSort('gpus'), '', zh.monitor.rowText).rows[0].subtitle,
    'P8 · 共享 1.0 GB',
    'localized shared-memory prose'
  )
})

runCase('socket rows sort by connections then hosts and keep unique ids for duplicate sockets', () => {
  const view = build(snapshot, 'sockets', getMonitorDetailDefaultSort('sockets'), '')
  assertDeepEqual(titles(view), ['postgres', 'sshd', 'sshd', 'avahi'], 'connections desc')
  assertEqual(view.rows[1].metrics[1].value, '5', 'host count breaks connection ties')
  const ids = new Set(view.rows.map((row) => row.id))
  assertEqual(ids.size, view.rows.length, 'duplicate sockets must not share a React key')
  assertEqual(view.rows[0].subtitle, 'TCP 127.0.0.1:5432 · LISTEN · PID 7', 'socket subtitle')
  assertEqual(view.rows[3].title, 'avahi', 'process name is the title')
  assertEqual(view.rows[3].subtitle, 'UDP *:* · LISTEN · PID 99', 'missing port renders as wildcard')
  assertEqual(view.rows[3].idle, true, 'sockets without connections are idle')
  const byPort = build(snapshot, 'sockets', { key: 'port', direction: 'asc' }, '5432')
  assertDeepEqual(titles(byPort), ['postgres'], 'endpoint text is searchable')
})

runCase('storage rows expose usage, free, used and size with pressure tones and meters', () => {
  const view = build(snapshot, 'disks', getMonitorDetailDefaultSort('disks'), '')
  assertDeepEqual(titles(view), ['/srv/data', '/', '/boot'], 'usage desc')
  const pressured = view.rows[0]
  assertDeepEqual(
    pressured.metrics.map((entry) => `${entry.label}=${entry.value}`),
    ['USE=91.0%', 'FREE=9.0 GB', 'USED=91.0 GB', 'SIZE=100.0 GB'],
    'storage metrics'
  )
  assertEqual(pressured.metrics[0].tone, 'danger', 'usage above 85% is dangerous')
  assertEqual(pressured.meter?.percent, 91, 'meter follows usage')
  assertEqual(pressured.meter?.tone, 'danger', 'meter tone follows usage')
  assertEqual(view.rows[1].meter?.tone, 'default', 'normal usage keeps the default tone')
  const byFree = build(snapshot, 'disks', getMonitorDetailDefaultSort('disks', 'free'), '')
  assertEqual(byFree.rows[0].title, '/boot', 'least free space first')
  const byFilesystem = build(snapshot, 'disks', getMonitorDetailDefaultSort('disks'), 'nvme1')
  assertDeepEqual(titles(byFilesystem), ['/srv/data'], 'filesystem is searchable')
})

runCase('core view uses the grid presentation and can be re-ordered by load', () => {
  const byIndex = build(snapshot, 'cores', getMonitorDetailDefaultSort('cores'), '')
  assertEqual(byIndex.presentation, 'grid', 'cores render as a grid')
  assertDeepEqual(titles(byIndex), ['CPU00', 'CPU01', 'CPU02', 'CPU03'], 'index order')
  const byLoad = build(snapshot, 'cores', { key: 'load', direction: 'desc' }, '')
  assertDeepEqual(titles(byLoad), ['CPU01', 'CPU02', 'CPU00', 'CPU03'], 'load order')
  assertEqual(byLoad.rows[0].meter?.tone, 'danger', 'hot cores are highlighted')
  const filtered = build(snapshot, 'cores', getMonitorDetailDefaultSort('cores'), 'cpu01')
  assertDeepEqual(titles(filtered), ['CPU01'], 'core label is searchable')
})

runCase('gpu rows keep missing telemetry explicit instead of dropping columns', () => {
  const view = build(snapshot, 'gpus', getMonitorDetailDefaultSort('gpus'), '')
  assertDeepEqual(titles(view), ['RTX B', 'RTX A'], 'utilization desc')
  assertDeepEqual(
    view.rows[0].metrics.map((entry) => entry.value),
    ['80.0%', '95.0%', '7.4 GB / 7.8 GB', '200 W / 250 W', '70°C'],
    'full telemetry row'
  )
  assertEqual(view.rows[0].metrics[1].tone, 'danger', 'vram pressure tone')
  assertDeepEqual(
    view.rows[1].metrics.map((entry) => entry.value).slice(3),
    ['--', '--'],
    'missing power and temperature render as placeholders'
  )
})

runCase('every sortable column header maps to a sort option of its resource', () => {
  for (const resourceId of MONITOR_DETAIL_RESOURCE_IDS) {
    const view = build(snapshot, resourceId, getMonitorDetailDefaultSort(resourceId), '')
    const sortKeys = new Set(view.sortOptions.map((option) => option.key))
    assertEqual(sortKeys.has(view.titleColumn.id), true, `${resourceId} name column must be sortable`)
    assertEqual(sortKeys.has(view.sort.key), true, `${resourceId} default sort must be a listed option`)
  }
})

runCase('stacked rows lead with the sorted metric and keep the remaining column order', () => {
  const disk = build(snapshot, 'disks', getMonitorDetailDefaultSort('disks'), '').rows[0]
  const ids = (metrics: Array<{ id: string }>) => metrics.map((entry) => entry.id)
  assertDeepEqual(ids(prioritizeSortedMetric(disk.metrics, 'usage')), ['usage', 'free', 'used', 'size'], 'already first')
  assertDeepEqual(ids(prioritizeSortedMetric(disk.metrics, 'size')), ['size', 'usage', 'free', 'used'], 'promoted')
  assertDeepEqual(ids(prioritizeSortedMetric(disk.metrics, 'mount')), ['usage', 'free', 'used', 'size'], 'name sorts keep order')
  const promoted = prioritizeSortedMetric(disk.metrics, 'free')
  assert(promoted !== disk.metrics, 'a new array is returned')
  assertEqual(disk.metrics[0].id, 'usage', 'the row model is not mutated')
})

runCase('a missing snapshot yields an empty view that keeps the sort controls', () => {
  const view = build(null, 'processes', { key: 'memory', direction: 'asc' }, 'node')
  assertEqual(view.rows.length, 0, 'no rows without a snapshot')
  assertEqual(view.totalCount, 0, 'no total without a snapshot')
  assertDeepEqual(view.sort, { key: 'memory', direction: 'asc' }, 'the chosen sort is kept')
  assertEqual(view.sortOptions.length, 4, 'sort controls stay available')
})

runCase('an unknown sort key falls back to the default sort in the built view', () => {
  const view = build(snapshot, 'disks', { key: 'cpu', direction: 'asc' }, '')
  assertDeepEqual(view.sort, { key: 'usage', direction: 'desc' }, 'effective sort is reported')
})

runCase('sortMonitorEntries gives the overview the same order as the detail default', () => {
  const sorted = sortMonitorEntries('sockets', snapshot.networkConnections)
  assertDeepEqual(
    sorted.map((entry) => `${entry.processName}:${entry.remoteHostCount}`),
    ['postgres:1', 'sshd:5', 'sshd:2', 'avahi:0'],
    'overview socket preview matches the detail ordering'
  )
  assertEqual(sortMonitorEntries('disks', undefined).length, 0, 'missing collections sort to an empty list')
  const original = snapshot.disks.map((entry: { mountPoint: string }) => entry.mountPoint).join(',')
  sortMonitorEntries('disks', snapshot.disks)
  assertEqual(
    snapshot.disks.map((entry: { mountPoint: string }) => entry.mountPoint).join(','),
    original,
    'sorting never mutates the snapshot'
  )
})

runCase('layout tiers rows from compact to stacked to table and switches navigation and filter', () => {
  const narrow = resolveMonitorDetailLayout(175, 1078, 2)
  assertDeepEqual(
    narrow,
    { navigation: 'select', filter: 'toggle', rows: 'compact', showBackLabel: false },
    'narrow side panel'
  )
  assertEqual(resolveMonitorDetailLayout(250, 800, 2).rows, 'stacked', 'stacked rows start at 250px')
  assertEqual(resolveMonitorDetailLayout(249, 800, 2).rows, 'compact', 'narrower rows put metrics under the name')
  const medium = resolveMonitorDetailLayout(420, 800, 2)
  assertDeepEqual(
    medium,
    { navigation: 'select', filter: 'inline', rows: 'table', showBackLabel: true },
    'medium panel fits two metric columns'
  )
  assertEqual(resolveMonitorDetailLayout(420, 800, 4).rows, 'stacked', 'four metric columns need more width')
  const wide = resolveMonitorDetailLayout(900, 900, 5)
  assertDeepEqual(
    wide,
    { navigation: 'tabs', filter: 'inline', rows: 'table', showBackLabel: true },
    'wide panel'
  )
})

runCase('layout collapses the filter on short panels and treats unmeasured panels as narrow', () => {
  assertEqual(resolveMonitorDetailLayout(980, 200, 2).filter, 'toggle', 'short bands hide the filter field')
  assertEqual(resolveMonitorDetailLayout(980, 200, 2).navigation, 'tabs', 'short wide bands keep tabs')
  assertDeepEqual(
    resolveMonitorDetailLayout(Number.NaN, 0, Number.NaN),
    { navigation: 'select', filter: 'toggle', rows: 'compact', showBackLabel: false },
    'invalid measurements fall back to the compact layout'
  )
  assertEqual(resolveMonitorDetailLayout(392, 600, 2).rows, 'table', 'table threshold is inclusive')
  assertEqual(resolveMonitorDetailLayout(391, 600, 2).rows, 'stacked', 'below the threshold rows stack')
})

runCase('sort options declare text or numeric values so directions can be worded per kind', () => {
  const textKeys: string[] = []
  for (const resourceId of MONITOR_DETAIL_RESOURCE_IDS) {
    const view = build(snapshot, resourceId, getMonitorDetailDefaultSort(resourceId), '')
    for (const option of view.sortOptions) {
      if (option.valueKind === 'text') textKeys.push(`${resourceId}.${option.key}`)
    }
  }
  assertDeepEqual(
    textKeys,
    ['processes.name', 'interfaces.name', 'sockets.process', 'disks.mount', 'gpus.name'],
    'only name-like keys are text'
  )
  assertEqual(resolveMonitorSortOrderKey('text', 'asc'), 'textAsc', 'A→Z')
  assertEqual(resolveMonitorSortOrderKey('text', 'desc'), 'textDesc', 'Z→A')
  assertEqual(resolveMonitorSortOrderKey('number', 'asc'), 'numberAsc', 'lowest first')
  assertEqual(resolveMonitorSortOrderKey('number', 'desc'), 'numberDesc', 'highest first')
})

runCase('escape clears the filter first, closes a toggled filter row, then leaves the view', () => {
  assertEqual(
    resolveMonitorDetailEscapeAction({ query: 'ssh', filterMode: 'inline', filterRowOpen: false }),
    'clear-query',
    'a typed filter is cleared first in inline mode'
  )
  assertEqual(
    resolveMonitorDetailEscapeAction({ query: 'ssh', filterMode: 'toggle', filterRowOpen: true }),
    'clear-query',
    'a typed filter is cleared first in toggle mode'
  )
  assertEqual(
    resolveMonitorDetailEscapeAction({ query: '', filterMode: 'toggle', filterRowOpen: true }),
    'close-filter',
    'an empty toggled filter row closes next'
  )
  assertEqual(
    resolveMonitorDetailEscapeAction({ query: '', filterMode: 'inline', filterRowOpen: true }),
    'back',
    'a filter row flag left from a narrower layout never swallows Escape'
  )
  assertEqual(
    resolveMonitorDetailEscapeAction({ query: '', filterMode: 'toggle', filterRowOpen: false }),
    'back',
    'nothing to close leaves the view'
  )
})

runCase('every visible metric column can be sorted by clicking its sort control', () => {
  for (const resourceId of MONITOR_DETAIL_RESOURCE_IDS) {
    const view = build(snapshot, resourceId, getMonitorDetailDefaultSort(resourceId), '')
    const sortKeys = new Set(view.sortOptions.map((option) => option.key))
    for (const column of view.columns) {
      assertEqual(sortKeys.has(column.id), true, `${resourceId}.${column.id} must be sortable`)
    }
  }
  const byUsed = build(snapshot, 'disks', getMonitorDetailDefaultSort('disks', 'used'), '')
  assertDeepEqual(byUsed.sort, { key: 'used', direction: 'desc' }, 'used space sorts largest first')
  assertDeepEqual(titles(byUsed), ['/srv/data', '/', '/boot'], 'disk used order')
  const byPower = build(snapshot, 'gpus', getMonitorDetailDefaultSort('gpus', 'power'), '')
  assertDeepEqual(titles(byPower), ['RTX B', 'RTX A'], 'gpus without power telemetry sort after measured ones')
  const byTemperatureAsc = build(snapshot, 'gpus', { key: 'temperature', direction: 'asc' }, '')
  assertDeepEqual(byTemperatureAsc.sort, { key: 'temperature', direction: 'asc' }, 'temperature can flip')
  const byGpuMemory = build(snapshot, 'gpus', getMonitorDetailDefaultSort('gpus', 'memory'), '')
  assertDeepEqual(titles(byGpuMemory), ['RTX B', 'RTX A'], 'gpu memory used order')
})

runCase('clearing the filter keeps focus on the field that stays or the toggle that reopens it', () => {
  assertEqual(
    resolveMonitorFilterFocusAfterClear({ filterMode: 'inline', filterRowOpen: false }),
    'filter-field',
    'the always-visible field keeps focus'
  )
  assertEqual(
    resolveMonitorFilterFocusAfterClear({ filterMode: 'toggle', filterRowOpen: true }),
    'filter-field',
    'an explicitly opened filter row stays'
  )
  assertEqual(
    resolveMonitorFilterFocusAfterClear({ filterMode: 'toggle', filterRowOpen: false }),
    'filter-toggle',
    'a field shown only for its text disappears, so focus goes to the search toggle'
  )
})

runCase('navigation focus waits for its target and never moves focus the user took elsewhere', () => {
  const back = { target: 'overview' as const, entryKey: 'disks' }
  const step = (overrides: Partial<Parameters<typeof resolveMonitorNavigationFocusStep>[0]>) =>
    resolveMonitorNavigationFocusStep({
      request: back,
      detailOpen: false,
      overviewRendered: true,
      focusIsFree: true,
      ...overrides,
    })
  assertEqual(step({ request: null }), 'wait', 'nothing pending')
  assertEqual(step({}), 'restore-overview', 'back with the overview rendered')
  assertEqual(step({ overviewRendered: false }), 'hold-on-status', 'back during a source gap waits on the status')
  assertEqual(
    step({ overviewRendered: false, focusIsFree: false }),
    'discard',
    'focus moved elsewhere during the gap is left alone'
  )
  assertEqual(step({ focusIsFree: false }), 'discard', 'the overview never pulls focus back from another panel')
  assertEqual(step({ detailOpen: true }), 'discard', 'reopening the detail supersedes a pending return')
  assertEqual(step({ request: { target: 'detail' }, detailOpen: true }), 'focus-detail', 'opening the detail')
  assertEqual(step({ request: { target: 'detail' }, detailOpen: false }), 'discard', 'a detail request after closing')
})

runCase('unnamed GPUs get the same numbered labels as the overview and unique row ids', () => {
  const unnamed = {
    ...snapshot,
    gpus: [
      { utilizationPercent: 10, memoryUsedMiB: 100, memoryTotalMiB: 1000 },
      { name: 'RTX', utilizationPercent: 50, memoryUsedMiB: 100, memoryTotalMiB: 1000 },
      { utilizationPercent: 30, memoryUsedMiB: 100, memoryTotalMiB: 1000 },
    ],
  }
  const byLoad = build(unnamed, 'gpus', getMonitorDetailDefaultSort('gpus'), '')
  assertDeepEqual(titles(byLoad), ['RTX', 'GPU 3', 'GPU 1'], 'labels follow snapshot positions, not sorted order')
  assertEqual(new Set(byLoad.rows.map((row) => row.id)).size, 3, 'row ids stay unique for unnamed GPUs')
  const byName = build(unnamed, 'gpus', getMonitorDetailDefaultSort('gpus', 'name'), '')
  assertDeepEqual(titles(byName), ['GPU 1', 'GPU 3', 'RTX'], 'name sort uses the displayed labels')
  const filtered = build(unnamed, 'gpus', getMonitorDetailDefaultSort('gpus'), 'gpu 3')
  assertDeepEqual(titles(filtered), ['GPU 3'], 'the displayed label is searchable')
  const overviewLabels = sortMonitorEntries('gpus', resolveMonitorGpuEntries(unnamed.gpus as any)).map(
    resolveGpuDisplayName
  )
  assertDeepEqual(overviewLabels, titles(byLoad), 'overview and detail list the same labels in the same order')
})

runCase('capped listings report their coverage whatever the sort', () => {
  assertDeepEqual(
    MONITOR_DETAIL_RESOURCE_IDS.map((resourceId) => `${resourceId}:${getMonitorDetailCoverage(resourceId)}`),
    [
      'processes:busiestByCpu',
      'cores:complete',
      'interfaces:complete',
      'sockets:listenersFirst',
      'disks:complete',
      'gpus:complete',
    ],
    'only the collector-capped listings are partial'
  )
  for (const key of ['cpu', 'memory', 'name', 'pid']) {
    const view = build(snapshot, 'processes', getMonitorDetailDefaultSort('processes', key), '')
    assertEqual(view.coverage, 'busiestByCpu', `sorting by ${key} keeps the CPU sample scope`)
  }
  assertEqual(build(null, 'sockets', getMonitorDetailDefaultSort('sockets'), '').coverage, 'listenersFirst', 'no snapshot')
})
