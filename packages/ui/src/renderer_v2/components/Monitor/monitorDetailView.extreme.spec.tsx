import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en } from '../../translations/en'
import { zh } from '../../translations/zh'
import type { MonitorDetailRequest } from './MonitorDetailView'

// Plain `tsx` compiles JSX with the classic runtime, but renderer modules such as the
// resource dropdown are written for the automatic runtime (tsconfig.web.json) and do not
// import React themselves; expose it the way the classic runtime expects.
;(globalThis as { React?: typeof React }).React = React
// The resource dropdown asks the preload bridge for the platform while rendering.
;(globalThis as { window?: unknown }).window = { gyshell: { system: { platform: 'linux' } } }
const { MonitorDetailView } = await import('./MonitorDetailView')

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const assert = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new Error(`ASSERT FAILED: ${message}`)
  }
}

const assertEqual = <T,>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const assertContains = (haystack: string, needle: string, message: string): void => {
  assert(haystack.includes(needle), `${message}. needle=${JSON.stringify(needle)}`)
}

const assertNotContains = (haystack: string, needle: string, message: string): void => {
  assert(!haystack.includes(needle), `${message}. needle=${JSON.stringify(needle)}`)
}

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1

const snapshot = {
  timestamp: 1,
  terminalId: 'term-a',
  system: { connectionType: 'ssh', platform: 'linux' },
  cpu: { usagePercent: 40 },
  processes: [
    { pid: 7, name: 'postgres', user: 'postgres', cpuPercent: 55, memoryBytes: 120 * 1024 ** 2, command: 'postgres: writer' },
    { pid: 300, name: 'node', user: 'app', cpuPercent: 12.5, memoryBytes: 900 * 1024 ** 2, command: 'node server.js' },
  ],
  disks: [
    { mountPoint: '/', filesystem: '/dev/root', totalBytes: 100, usedBytes: 91, availableBytes: 9, usagePercent: 91 },
  ],
} as any

const render = (
  request: MonitorDetailRequest,
  width: number,
  height: number,
  lastError: string | null = null,
  options: {
    snapshot?: unknown
    unavailableContent?: React.ReactNode
    labels?: typeof en.monitor
  } = {}
): string =>
  renderToStaticMarkup(
    <MonitorDetailView
      snapshot={'snapshot' in options ? (options.snapshot as typeof snapshot) : snapshot}
      lastError={lastError}
      unavailableContent={options.unavailableContent ?? null}
      request={request}
      width={width}
      height={height}
      labels={options.labels ?? en.monitor}
      backButtonRef={{ current: null }}
      onBack={() => undefined}
    />
  )

runCase('narrow panels use compact rows, a dropdown switcher and a filter toggle', () => {
  const html = render({ resourceId: 'processes' }, 175, 900)
  assertContains(html, 'monitor-detail is-rows-compact', 'compact row layout')
  assertContains(html, 'win-select-trigger', 'resource dropdown')
  assertContains(html, 'aria-label="Resource: Processes"', 'dropdown names the current resource')
  assertContains(html, 'aria-label="Filter rows"', 'filter toggle button')
  assertNotContains(html, 'monitor-detail-filter-input', 'filter field stays collapsed')
  assertNotContains(html, 'is-head', 'no column header without columns')
  assertNotContains(html, '<span>Overview</span>', 'back button is icon-only')
  assertContains(html, 'aria-label="Back to overview"', 'back button keeps an accessible name')
  assertContains(html, 'monitor-detail-metric-label">CPU', 'compact rows label their metrics')
})

runCase('wide panels use resource tabs, an inline filter and a sortable column header', () => {
  const html = render({ resourceId: 'processes' }, 900, 700)
  assertContains(html, 'monitor-detail is-rows-table', 'table row layout')
  assertContains(html, 'aria-label="Resource"', 'resource tab strip')
  assertContains(html, 'aria-current="page"', 'active resource tab')
  assertContains(html, 'monitor-detail-tab-count">2', 'tabs show row counts')
  assertContains(html, 'monitor-detail-tab-count">1', 'storage tab is offered')
  assertNotContains(html, '>GPUs<', 'resources without data are not offered')
  assertContains(html, 'placeholder="Filter Processes"', 'inline filter field')
  assertContains(html, 'monitor-detail-row is-head', 'sticky column header')
  assertContains(html, 'monitor-detail-metric is-sorted" data-rank="1"', 'sorted column is marked')
  assertContains(html, '<span>Overview</span>', 'back label shown when there is room')
  assert(html.indexOf('postgres') < html.indexOf('node server.js'), 'default CPU order')
})

runCase('opening from the memory card starts sorted by memory', () => {
  const html = render({ resourceId: 'processes', sortKey: 'memory' }, 900, 700)
  assertContains(
    html,
    'aria-pressed="true" aria-label="Sorted by MEM, highest first" title="Sort by MEM, lowest first">MEM',
    'the active sort states its current order and describes the next click'
  )
  assertContains(html, 'aria-pressed="false" aria-label="Sort by CPU, highest first"', 'inactive numeric sort')
  assert(html.indexOf('node server.js') < html.indexOf('postgres: writer'), 'largest memory first')
})

runCase('stacked rows lead with the sorted metric while tables keep column order', () => {
  const stacked = render({ resourceId: 'processes', sortKey: 'memory' }, 300, 700)
  assertContains(stacked, 'is-rows-stacked', 'stacked layout')
  const firstMetric = stacked.indexOf('monitor-detail-metric-label">')
  assert(stacked.slice(firstMetric, firstMetric + 40).includes('MEM'), 'memory metric comes first')
  const table = render({ resourceId: 'processes', sortKey: 'memory' }, 900, 700)
  const rowStart = table.indexOf('role="listitem"')
  const firstTableMetric = table.indexOf('monitor-detail-metric-label">', rowStart)
  assert(table.slice(firstTableMetric, firstTableMetric + 40).includes('CPU'), 'table keeps CPU column first')
})

runCase('short wide bands keep sort controls on the navigation row', () => {
  const html = render({ resourceId: 'processes' }, 900, 200)
  assertNotContains(html, 'monitor-detail-toolbar', 'no separate toolbar row')
  const navStart = html.indexOf('monitor-detail-nav')
  const sortIndex = html.indexOf('monitor-detail-sort"')
  assert(navStart >= 0 && sortIndex > navStart, 'sort group renders inside the navigation row')
  assertEqual(countOccurrences(html, 'monitor-detail-sort-btn'), 4, 'all process sort options')
})

runCase('storage rows carry pressure tones, meters and full metric columns', () => {
  const html = render({ resourceId: 'disks' }, 900, 700)
  assertContains(html, 'monitor-detail-metric tone-danger is-sorted', 'usage above 85% is dangerous')
  assertContains(html, 'monitor-detail-meter tone-danger', 'usage meter')
  assertContains(html, 'width:91%', 'meter width follows usage')
  for (const label of ['USE', 'FREE', 'USED', 'SIZE']) {
    assertContains(html, `${label}</span>`, `column ${label}`)
  }
  assertContains(html, 'aria-label="Sort by USED, highest first"', 'the USED column has a sort control')
})

runCase('missing resources and collection errors are explained in place', () => {
  const empty = render({ resourceId: 'gpus' }, 400, 600)
  assertContains(empty, 'GPUs: nothing reported by this target.', 'empty resource message')
  assertContains(empty, '>GPUs<', 'the active resource stays selectable even without data')
  const withError = render({ resourceId: 'processes' }, 400, 600, 'ssh timeout')
  assertContains(withError, 'monitor-banner is-warning', 'warning banner')
  assertContains(withError, 'ssh timeout', 'error text')
})

runCase('source gaps keep the detail chrome and show the status in place of the rows', () => {
  const waiting = <span className="test-status">Waiting for Local runtime...</span>
  const reconnecting = render({ resourceId: 'processes', sortKey: 'memory' }, 900, 700, 'ssh timeout', {
    unavailableContent: waiting,
  })
  assertContains(reconnecting, 'Waiting for Local runtime...', 'status replaces the rows')
  assertNotContains(reconnecting, 'role="listitem"', 'stale rows are hidden while the source is down')
  assertNotContains(reconnecting, 'monitor-banner', 'the status is not repeated as a banner')
  assertNotContains(reconnecting, 'monitor-detail-count', 'no row count for rows that are not shown')
  assertContains(reconnecting, 'aria-label="Back to overview"', 'back stays available')
  assertContains(reconnecting, 'aria-label="Sorted by MEM, highest first"', 'the chosen sort is kept')
  const collecting = render({ resourceId: 'disks' }, 175, 700, null, {
    snapshot: null,
    unavailableContent: <span>Collecting Local metrics...</span>,
  })
  assertContains(collecting, 'Collecting Local metrics...', 'first collection status')
  assertContains(collecting, 'aria-label="Resource: Storage"', 'the current resource stays selected')
  assertNotContains(collecting, 'nothing reported', 'a pending source is not reported as empty')
})

runCase('chinese labels localize chrome, row prose and source status while keeping abbreviations', () => {
  const withInterfaces = {
    ...snapshot,
    network: [
      { interface: 'eth0', rxBytesPerSec: 2048, txBytesPerSec: 0 },
      { interface: 'lo', rxBytesPerSec: 0, txBytesPerSec: 0 },
    ],
  }
  const html = render({ resourceId: 'interfaces' }, 900, 700, null, {
    snapshot: withInterfaces,
    labels: zh.monitor,
  })
  assertContains(html, '占流量 100.0%', 'localized traffic share')
  assertContains(html, '空闲', 'localized idle interface')
  assertContains(html, '<span>概览</span>', 'localized back label')
  assertContains(html, '>RX<', 'column abbreviations stay untranslated')
  assertEqual(zh.monitor.status.waitingForRuntime('Local'), '正在等待 Local 运行时…', 'zh waiting status')
  assertEqual(en.monitor.status.collectingMetrics('Local'), 'Collecting Local metrics...', 'en collecting status')
  assertEqual(en.monitor.status.runtimeExited('Local'), 'Local runtime exited.', 'en exited status')
})

runCase('text sort keys read A→Z / Z→A while numeric keys read lowest / highest first', () => {
  const byName = render({ resourceId: 'processes', sortKey: 'name' }, 900, 700)
  assertContains(
    byName,
    'aria-pressed="true" aria-label="Sorted by NAME, A→Z" title="Sort by NAME, Z→A">NAME',
    'active text sort'
  )
  assertContains(byName, 'aria-label="Sort by PID, lowest first"', 'inactive numeric key keeps numeric wording')
  const disks = render({ resourceId: 'disks' }, 900, 700)
  assertContains(disks, 'aria-label="Sort by MOUNT, A→Z"', 'mount points are text')
  assertContains(disks, 'aria-label="Sorted by USE, highest first"', 'usage is numeric')
  const zhMemory = render({ resourceId: 'processes', sortKey: 'memory' }, 900, 700, null, { labels: zh.monitor })
  assertContains(zhMemory, 'aria-label="当前按 MEM 从高到低 排序" title="按 MEM 从低到高 排序"', 'zh numeric wording')
  assertContains(zhMemory, 'aria-label="按 NAME A→Z 排序"', 'zh text wording')
})

runCase('process and socket listings state their sample scope next to the row count', () => {
  const byCpu = render({ resourceId: 'processes' }, 900, 700)
  assertContains(byCpu, 'title="Busiest 2 by CPU">Busiest 2 by CPU</span>', 'process scope replaces the bare count')
  const byMemory = render({ resourceId: 'processes', sortKey: 'memory' }, 175, 700)
  assertContains(byMemory, '>Busiest 2 by CPU</span>', 'sorting by memory keeps the CPU scope visible')
  const withSockets = {
    ...snapshot,
    networkConnections: [
      { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 22, state: 'LISTEN', isListening: true, processName: 'sshd', remoteHostCount: 0, connectionCount: 0 },
    ],
  }
  const sockets = render({ resourceId: 'sockets' }, 900, 700, null, { snapshot: withSockets })
  assertContains(sockets, '>First 1, listeners first</span>', 'socket scope')
  const disks = render({ resourceId: 'disks' }, 900, 700)
  assertContains(disks, 'title="1 row">1</span>', 'complete listings keep the bare count')
  const zhProcesses = render({ resourceId: 'processes' }, 900, 700, null, { labels: zh.monitor })
  assertContains(zhProcesses, '>CPU 占用最高的 2 个</span>', 'zh process scope')
  assertEqual(en.monitor.coverage.busiestByCpu.count(1, 16), '1 of the busiest 16 by CPU', 'filtered process scope')
  assertEqual(en.monitor.coverage.busiestByCpu.openDetail('Processes', 16), 'Processes: show the 16 busiest', 'entry title')
  assertEqual(en.monitor.openDetailTitle('Storage', 6), 'Storage: show all 6', 'complete listings keep "show all"')
  assertEqual(zh.monitor.coverage.busiestByCpu.openDetail('进程', 16), '查看 CPU 占用最高的 16 项进程', 'zh entry title')
})
