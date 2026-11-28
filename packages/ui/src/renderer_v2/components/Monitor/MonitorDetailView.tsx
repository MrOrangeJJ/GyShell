import React from 'react'
import { AlertTriangle, ArrowDown, ArrowUp, ChevronLeft, Search, X } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import type { AppStore } from '../../stores/AppStore'
import type { MonitorSnapshot } from '../../lib/ipcTypes'
import { Select } from '../../platform/Select'
import { isFindShortcutEvent } from '../../lib/textSearch'
import {
  MONITOR_DETAIL_RESOURCE_IDS,
  buildMonitorDetailView,
  getMonitorDetailDefaultSort,
  prioritizeSortedMetric,
  resolveMonitorDetailEscapeAction,
  resolveMonitorDetailLayout,
  resolveMonitorDetailResourceCounts,
  resolveMonitorFilterFocusAfterClear,
  resolveMonitorSortOrderKey,
  resolveNextMonitorDetailSort,
  type MonitorDetailMetric,
  type MonitorDetailResourceId,
  type MonitorDetailRow,
  type MonitorDetailSort,
  type MonitorSortDirection,
} from './monitorDetail'

type MonitorLabels = AppStore['i18n']['t']['monitor']

/** Which resource the detail view opens on, and with which sort (e.g. MEM from the memory card). */
export interface MonitorDetailRequest {
  resourceId: MonitorDetailResourceId
  sortKey?: string
}

interface MonitorDetailViewProps {
  /** Latest snapshot; null while the source has not reported yet. */
  snapshot: MonitorSnapshot | null
  lastError: string | null
  /**
   * Shown instead of the rows while the source is unavailable (runtime reconnecting, first
   * collection, collection error). The view stays mounted, so the chosen resource, sort and
   * filter survive the gap.
   */
  unavailableContent: React.ReactNode
  request: MonitorDetailRequest
  width: number
  height: number
  labels: MonitorLabels
  /** Owned by the parent, which focuses it only when the user opens the view. */
  backButtonRef: React.Ref<HTMLButtonElement>
  onBack: () => void
}

const SortArrow: React.FC<{ direction: MonitorSortDirection }> = ({ direction }) =>
  direction === 'desc' ? (
    <ArrowDown size={10} strokeWidth={2.4} aria-hidden="true" />
  ) : (
    <ArrowUp size={10} strokeWidth={2.4} aria-hidden="true" />
  )

const DetailMetric: React.FC<{
  metric: MonitorDetailMetric
  rank: number
  sorted: boolean
}> = ({ metric, rank, sorted }) => (
  <span
    className={`monitor-detail-metric tone-${metric.tone}${sorted ? ' is-sorted' : ''}`}
    data-rank={rank}
  >
    <span className="monitor-detail-metric-label">{metric.label}</span>
    <span className="monitor-detail-metric-value">{metric.value}</span>
  </span>
)

const DetailMeter: React.FC<{ meter: NonNullable<MonitorDetailRow['meter']> }> = ({ meter }) => (
  <span className={`monitor-detail-meter tone-${meter.tone}`} aria-hidden="true">
    <span className="monitor-detail-meter-fill" style={{ width: `${meter.percent}%` }} />
  </span>
)

/** First two metrics sit next to the name; the rest form an extra line on stacked rows. */
const PRIMARY_METRIC_COUNT = 2

export const MonitorDetailView: React.FC<MonitorDetailViewProps> = observer(
  ({
    snapshot,
    lastError,
    unavailableContent,
    request,
    width,
    height,
    labels,
    backButtonRef,
    onBack,
  }) => {
    const [resourceId, setResourceId] = React.useState<MonitorDetailResourceId>(
      request.resourceId
    )
    const [sortByResource, setSortByResource] = React.useState<
      Partial<Record<MonitorDetailResourceId, MonitorDetailSort>>
    >(() => ({
      [request.resourceId]: getMonitorDetailDefaultSort(request.resourceId, request.sortKey),
    }))
    const [query, setQuery] = React.useState('')
    const [filterOpen, setFilterOpen] = React.useState(false)
    const rootRef = React.useRef<HTMLElement | null>(null)
    const filterInputRef = React.useRef<HTMLInputElement | null>(null)
    const filterToggleRef = React.useRef<HTMLButtonElement | null>(null)
    const filterFieldRef = React.useRef<HTMLDivElement | null>(null)
    const noMatchesRef = React.useRef<HTMLDivElement | null>(null)
    const scrollRef = React.useRef<HTMLDivElement | null>(null)
    const pendingFilterFocusRef = React.useRef(false)

    const counts = resolveMonitorDetailResourceCounts(snapshot)
    const resourceIds = MONITOR_DETAIL_RESOURCE_IDS.filter(
      (id) => counts[id] > 0 || id === resourceId
    )
    const view = buildMonitorDetailView(
      snapshot,
      resourceId,
      sortByResource[resourceId] || getMonitorDetailDefaultSort(resourceId),
      query,
      labels.rowText
    )
    const layout = resolveMonitorDetailLayout(width, height, view.columns.length)
    // The toggled filter row only exists in toggle mode; a flag left from a narrower layout
    // is ignored while the field is always shown.
    const filterRowOpen = layout.filter === 'toggle' && filterOpen
    const showFilterField = layout.filter === 'inline' || filterRowOpen || query.length > 0
    const resourceLabel = labels.resources[resourceId]

    React.useEffect(() => {
      if (!showFilterField || !pendingFilterFocusRef.current) {
        return
      }
      pendingFilterFocusRef.current = false
      filterInputRef.current?.focus()
      filterInputRef.current?.select()
    }, [showFilterField, filterOpen])

    // A new resource, order or filter starts reading from the top of the list.
    const scrollListToTop = () => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
      }
    }

    const updateQuery = (nextQuery: string) => {
      scrollListToTop()
      setQuery(nextQuery)
    }

    // Clearing removes the clear button, the "no matches" state and, when the field only
    // showed because it held text, the field itself. Focus on any of them moves to the
    // field that stays or to the search toggle that reopens it, never to <body>.
    const clearQuery = React.useCallback(() => {
      const active = document.activeElement
      const focusWillBeRemoved =
        active instanceof Node &&
        Boolean(filterFieldRef.current?.contains(active) || noMatchesRef.current?.contains(active))
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
      }
      setQuery('')
      if (!focusWillBeRemoved) {
        return
      }
      const target = resolveMonitorFilterFocusAfterClear({ filterMode: layout.filter, filterRowOpen })
      if (target === 'filter-field') {
        filterInputRef.current?.focus()
      } else {
        filterToggleRef.current?.focus()
      }
    }, [filterRowOpen, layout.filter])

    const focusFilter = React.useCallback(() => {
      if (filterInputRef.current) {
        filterInputRef.current.focus()
        filterInputRef.current.select()
        return
      }
      pendingFilterFocusRef.current = true
      setFilterOpen(true)
    }, [])

    // Escape steps back one level: clear the filter, close it, then leave the detail view.
    // Native listener on window so open popups (resource dropdown) that stop the event on
    // document consume their own Escape first; only keys from inside this view count.
    React.useEffect(() => {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) {
          return
        }
        const root = rootRef.current
        if (!root || !(event.target instanceof Node) || !root.contains(event.target)) {
          return
        }
        event.preventDefault()
        const action = resolveMonitorDetailEscapeAction({
          query,
          filterMode: layout.filter,
          filterRowOpen,
        })
        if (action === 'clear-query') {
          clearQuery()
          return
        }
        if (action === 'close-filter') {
          setFilterOpen(false)
          filterToggleRef.current?.focus()
          return
        }
        onBack()
      }
      window.addEventListener('keydown', onKeyDown)
      return () => {
        window.removeEventListener('keydown', onKeyDown)
      }
    }, [clearQuery, filterRowOpen, layout.filter, onBack, query])

    const handleKeyDownCapture = (event: React.KeyboardEvent<HTMLElement>) => {
      if (!isFindShortcutEvent(event)) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      focusFilter()
    }

    const selectResource = (nextResourceId: MonitorDetailResourceId) => {
      if (nextResourceId === resourceId) {
        return
      }
      scrollListToTop()
      setResourceId(nextResourceId)
      setQuery('')
      setFilterOpen(false)
    }

    const changeSort = (key: string) => {
      scrollListToTop()
      setSortByResource((current) => ({
        ...current,
        [resourceId]: resolveNextMonitorDetailSort(resourceId, view.sort, key),
      }))
    }

    const toggleFilter = () => {
      if (showFilterField) {
        updateQuery('')
        setFilterOpen(false)
        return
      }
      focusFilter()
    }

    const shownCount = view.rows.length
    // Capped listings state their scope (e.g. the busiest processes by CPU) whatever the
    // current sort, so re-sorting by memory or name never reads as a complete list.
    const countText =
      view.coverage !== 'complete'
        ? labels.coverage[view.coverage].count(shownCount, view.totalCount)
        : shownCount === view.totalCount
          ? `${view.totalCount}`
          : `${shownCount}/${view.totalCount}`
    const countTitle =
      view.coverage !== 'complete' ? countText : labels.rowCount(shownCount, view.totalCount)
    // Short bands with room for tabs keep the sort controls on the navigation row so one
    // more data row stays visible; elsewhere they get their own toolbar row.
    const mergeSortIntoNavigation = layout.navigation === 'tabs' && layout.filter === 'toggle'
    const sortControls = (
      <>
        <div className="monitor-detail-sort" role="group" aria-label={labels.sortBy}>
          {view.sortOptions.map((option) => {
            const isActive = option.key === view.sort.key
            const next = resolveNextMonitorDetailSort(resourceId, view.sort, option.key)
            const nextAction = labels.sortAction(
              option.label,
              labels.sortOrder[resolveMonitorSortOrderKey(option.valueKind, next.direction)]
            )
            // The active button names the current order (the arrow is decorative); its
            // tooltip, also read as the description, tells what the next click does.
            return (
              <button
                key={option.key}
                type="button"
                className={isActive ? 'monitor-detail-sort-btn is-active' : 'monitor-detail-sort-btn'}
                aria-pressed={isActive}
                aria-label={
                  isActive
                    ? labels.sortCurrent(
                        option.label,
                        labels.sortOrder[resolveMonitorSortOrderKey(option.valueKind, view.sort.direction)]
                      )
                    : nextAction
                }
                title={nextAction}
                onClick={() => changeSort(option.key)}
              >
                {option.label}
                {isActive && <SortArrow direction={view.sort.direction} />}
              </button>
            )
          })}
        </div>
        {!unavailableContent && (
          <span className="monitor-detail-count" title={countTitle}>
            {countText}
          </span>
        )}
      </>
    )

    const renderRows = () => {
      if (unavailableContent) {
        return unavailableContent
      }
      if (view.totalCount === 0) {
        return <div className="monitor-detail-empty">{labels.emptyResource(resourceLabel)}</div>
      }
      if (shownCount === 0) {
        return (
          <div ref={noMatchesRef} className="monitor-detail-empty">
            <span>{labels.noMatches}</span>
            <button type="button" className="monitor-detail-text-btn" onClick={clearQuery}>
              {labels.clearFilter}
            </button>
          </div>
        )
      }
      if (view.presentation === 'grid') {
        return (
          <div className="monitor-detail-grid" role="list">
            {view.rows.map((row) => (
              <div key={row.id} className="monitor-detail-cell" role="listitem" title={row.hint}>
                <span className="monitor-detail-cell-title">{row.title}</span>
                {row.metrics.map((metric) => (
                  <span key={metric.id} className={`monitor-detail-cell-value tone-${metric.tone}`}>
                    {metric.value}
                  </span>
                ))}
                {row.meter && <DetailMeter meter={row.meter} />}
              </div>
            ))}
          </div>
        )
      }
      return (
        <div
          className="monitor-detail-list"
          role="list"
          style={{ '--monitor-detail-metric-count': view.columns.length } as React.CSSProperties}
        >
          {layout.rows === 'table' && (
            <div className="monitor-detail-row is-head" aria-hidden="true">
              <span
                className={`monitor-detail-row-name${view.sort.key === view.titleColumn.id ? ' is-sorted' : ''}`}
              >
                {view.titleColumn.label}
                {view.sort.key === view.titleColumn.id && <SortArrow direction={view.sort.direction} />}
              </span>
              {view.columns.map((column, index) => (
                <span
                  key={column.id}
                  className={`monitor-detail-metric${view.sort.key === column.id ? ' is-sorted' : ''}`}
                  data-rank={index + 1}
                >
                  {view.sort.key === column.id && <SortArrow direction={view.sort.direction} />}
                  {column.label}
                </span>
              ))}
            </div>
          )}
          {view.rows.map((row) => {
            // Table columns keep a fixed order; narrower rows lead with the sorted metric.
            const metrics =
              layout.rows === 'table'
                ? row.metrics
                : prioritizeSortedMetric(row.metrics, view.sort.key)
            return (
              <div
                key={row.id}
                className={row.idle ? 'monitor-detail-row is-idle' : 'monitor-detail-row'}
                role="listitem"
                title={row.hint}
              >
                <span className="monitor-detail-row-name">
                  <span className="monitor-detail-row-title">{row.title}</span>
                  {row.subtitle && (
                    <span className="monitor-detail-row-subtitle">{row.subtitle}</span>
                  )}
                </span>
                <span className="monitor-detail-row-values">
                  {metrics.slice(0, PRIMARY_METRIC_COUNT).map((metric, index) => (
                    <DetailMetric
                      key={metric.id}
                      metric={metric}
                      rank={index + 1}
                      sorted={metric.id === view.sort.key}
                    />
                  ))}
                </span>
                {metrics.length > PRIMARY_METRIC_COUNT && (
                  <span className="monitor-detail-row-extra">
                    {metrics.slice(PRIMARY_METRIC_COUNT).map((metric, index) => (
                      <DetailMetric
                        key={metric.id}
                        metric={metric}
                        rank={index + PRIMARY_METRIC_COUNT + 1}
                        sorted={metric.id === view.sort.key}
                      />
                    ))}
                  </span>
                )}
                {row.meter && <DetailMeter meter={row.meter} />}
              </div>
            )
          })}
        </div>
      )
    }

    return (
      <section
        ref={rootRef}
        className={`monitor-detail is-rows-${layout.rows}`}
        data-monitor-detail-resource={resourceId}
        aria-label={resourceLabel}
        tabIndex={-1}
        onKeyDownCapture={handleKeyDownCapture}
      >
        <header className="monitor-detail-header">
          <div className="monitor-detail-nav">
            <button
              ref={backButtonRef}
              type="button"
              className="monitor-detail-back"
              title={`${labels.backToOverview} (Esc)`}
              aria-label={labels.backToOverview}
              onClick={onBack}
            >
              <ChevronLeft size={14} strokeWidth={2.2} aria-hidden="true" />
              {layout.showBackLabel && <span>{labels.overview}</span>}
            </button>
            {layout.navigation === 'tabs' ? (
              <nav className="monitor-detail-tabs" aria-label={labels.resourceSwitcher}>
                {resourceIds.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={id === resourceId ? 'monitor-detail-tab is-active' : 'monitor-detail-tab'}
                    aria-current={id === resourceId ? 'page' : undefined}
                    onClick={() => selectResource(id)}
                  >
                    <span>{labels.resources[id]}</span>
                    <span className="monitor-detail-tab-count">{counts[id]}</span>
                  </button>
                ))}
              </nav>
            ) : (
              <div className="monitor-detail-switcher">
                <Select
                  className="monitor-detail-switcher-trigger"
                  value={resourceId}
                  options={resourceIds.map((id) => ({ value: id, label: labels.resources[id] }))}
                  onChange={(next) => {
                    // The chosen option unmounts with its menu; keep focus inside the view
                    // so Escape and Tab continue from the switcher.
                    rootRef.current
                      ?.querySelector<HTMLElement>('.monitor-detail-switcher-trigger')
                      ?.focus({ preventScroll: true })
                    selectResource(next as MonitorDetailResourceId)
                  }}
                  ariaLabel={labels.resourceSwitcher}
                />
              </div>
            )}
            {mergeSortIntoNavigation && sortControls}
            {layout.filter === 'toggle' && (
              <button
                ref={filterToggleRef}
                type="button"
                className={showFilterField ? 'monitor-detail-icon-btn is-active' : 'monitor-detail-icon-btn'}
                title={labels.filter}
                aria-label={labels.filter}
                aria-pressed={showFilterField}
                onClick={toggleFilter}
              >
                <Search size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
            )}
          </div>
          {(showFilterField || !mergeSortIntoNavigation) && (
            <div className="monitor-detail-toolbar">
              {showFilterField && (
                <div ref={filterFieldRef} className="monitor-detail-filter">
                  <Search size={12} strokeWidth={2.2} aria-hidden="true" />
                  <input
                    ref={filterInputRef}
                    className="monitor-detail-filter-input"
                    value={query}
                    placeholder={labels.filterPlaceholder(resourceLabel)}
                    aria-label={labels.filter}
                    spellCheck={false}
                    onChange={(event) => updateQuery(event.target.value)}
                  />
                  {query && (
                    <button
                      type="button"
                      className="monitor-detail-filter-clear"
                      title={labels.clearFilter}
                      aria-label={labels.clearFilter}
                      onClick={clearQuery}
                    >
                      <X size={12} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
              {!mergeSortIntoNavigation && sortControls}
            </div>
          )}
        </header>
        {lastError && !unavailableContent && (
          <div className="monitor-banner is-warning">
            <AlertTriangle size={14} />
            <span>{lastError}</span>
          </div>
        )}
        <div ref={scrollRef} className="monitor-detail-scroll monitor-scroll-area">
          {renderRows()}
        </div>
      </section>
    )
  }
)
