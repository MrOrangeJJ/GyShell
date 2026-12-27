import React from 'react'
import { createPortal } from 'react-dom'
import { observer } from 'mobx-react-lite'
import {
  Loader2,
  Check,
  CircleHelp,
  CircleStop,
  Terminal,
  FastForward,
  FilePen,
  FilePlus,
  FileX,
  Ban,
  ChevronRight,
  ChevronDown,
  ShieldAlert,
  AlertTriangle,
  X,
  XCircle,
} from 'lucide-react'
import type { ChatMessage } from '../../stores/ChatStore'
import {
  describeTerminalInput,
  extractCommandOutputDisplayText,
  revealHiddenCharacters,
} from '@gyshell/shared'
import {
  commandDurationNote,
  commandStateLabel,
  commandStatusNote,
  describeCommandResult,
  describesCommand,
  getCommandPresentation,
  getExcerptedLineCount,
  type CommandPresentation,
  type ToolCallLabels,
  type ToolCallTone,
} from './commandPresentation'
import {
  buildSeamlessStepPresentation,
  getSeamlessStepTone,
  isSeamlessGroupRunning,
  sliceFromStartAtUnicodeBoundary,
  summarizeSeamlessGroup,
  type SeamlessStepDetail,
  type SeamlessStepPresentation,
} from './seamlessToolPresentation'
import { formatElapsedTime } from '../Terminal/terminalActivityModel'
import {
  ShowInTerminalButton,
  ToolCard,
  ToolCardDetails,
  ToolCardExcerpt,
  useBannerSelection,
} from './ToolCard'
import { TerminalInputText } from './TerminalInputText'
import './chatBanner.scss'

const useControllableBoolean = (
  controlledValue: boolean | undefined,
  defaultValue: boolean,
  onChange?: (nextValue: boolean) => void,
) => {
  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue)
  const isControlled = typeof controlledValue === 'boolean'
  const value = isControlled ? controlledValue : uncontrolledValue

  const setValue = React.useCallback(
    (nextValue: boolean | ((currentValue: boolean) => boolean)) => {
      const resolvedValue =
        typeof nextValue === 'function'
          ? nextValue(value)
          : nextValue
      if (!isControlled) {
        setUncontrolledValue(resolvedValue)
      }
      onChange?.(resolvedValue)
    },
    [isControlled, onChange, value],
  )

  return [value, setValue] as const
}

const parseDiff = (diff: string) => {
  const lines = diff ? diff.split('\n') : []
  let added = 0
  let removed = 0
  const items = lines.map((line) => {
    if (
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('@@') ||
      line.startsWith('+++') ||
      line.startsWith('---')
    ) {
      return { kind: 'meta' as const, text: line }
    }
    if (line.startsWith('+')) {
      added += 1
      return { kind: 'add' as const, text: line }
    }
    if (line.startsWith('-')) {
      removed += 1
      return { kind: 'del' as const, text: line }
    }
    return { kind: 'ctx' as const, text: line }
  })
  return { items, added, removed }
}

const CommandStateIcon: React.FC<{ presentation: CommandPresentation }> = ({
  presentation: { state, isRunning, tone },
}) => {
  if (isRunning) return <Loader2 size={13} className="spin" />
  switch (state) {
    case 'background':
      return <FastForward size={13} />
    case 'failed':
      return <X size={13} strokeWidth={2.6} />
    case 'blocked':
    case 'denied':
    case 'expired':
    case 'not-run':
      return <Ban size={13} />
    case 'stopped':
      return <CircleStop size={13} />
    case 'unknown':
      return <CircleHelp size={13} />
    default:
      return tone === 'warning' ? (
        <AlertTriangle size={13} />
      ) : (
        <Check size={13} strokeWidth={2.6} />
      )
  }
}

/** Running commands say for how long once they take a while. */
const RUNNING_TIME_SHOWN_AFTER_MS = 10_000

const RunningTime: React.FC<{ since: number }> = ({ since }) => {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = now - since
  return elapsed >= RUNNING_TIME_SHOWN_AFTER_MS ? (
    <> · {formatElapsedTime(elapsed)}</>
  ) : null
}

const useDisplayOutput = (msg: ChatMessage): string =>
  React.useMemo(
    () => extractCommandOutputDisplayText(msg.metadata?.output || ''),
    [msg.metadata?.output],
  )

export const CommandBanner = observer(({
  msg,
  labels,
  expanded: expandedProp,
  onExpandedChange,
  isSkipping: isSkippingProp,
  onSkippingChange,
}: {
  msg: ChatMessage
  labels: ToolCallLabels
  expanded?: boolean
  onExpandedChange?: (nextValue: boolean) => void
  isSkipping?: boolean
  onSkippingChange?: (nextValue: boolean) => void
}) => {
  const presentation = getCommandPresentation(msg)
  const isWaited = presentation.state === 'running'
  const output = useDisplayOutput(msg)
  const intent = msg.metadata?.intent?.trim()
  const [open, setOpen] = useControllableBoolean(
    expandedProp,
    false,
    onExpandedChange,
  )
  const [isSkipping, setIsSkipping] = useControllableBoolean(
    isSkippingProp,
    false,
    onSkippingChange,
  )

  React.useEffect(() => {
    if (isSkipping && !isWaited) setIsSkipping(false)
  }, [isSkipping, isWaited, setIsSkipping])

  const handleSkipWait = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isSkipping || !isWaited) return
    setIsSkipping(true)
    const feedbackId = msg.backendMessageId || msg.id
    try {
      await window.gyshell.agent.replyMessage(feedbackId, { type: 'SKIP_WAIT' })
    } catch (err) {
      console.error('Failed to skip wait:', err)
      setIsSkipping(false)
    }
  }

  const status = commandStatusNote(presentation, labels)
  const duration = commandDurationNote(msg)
  return (
    <ToolCard
      kind="command"
      tone={presentation.tone}
      icon={<CommandStateIcon presentation={presentation} />}
      title={
        intent ? (
          <span className="tool-card-intent">{intent}</span>
        ) : (
          <code>$ {msg.content}</code>
        )
      }
      label={`${intent || msg.content} (${status || commandStateLabel(presentation, labels)})`}
      note={
        status || duration ? (
          <>
            {status ? <strong>{status}</strong> : null}
            {presentation.isRunning ? <RunningTime since={msg.timestamp} /> : null}
            {status && duration ? ' · ' : ''}
            {duration}
          </>
        ) : null
      }
      actions={
        <>
          {isWaited ? (
            <button
              type="button"
              className="tool-card-action"
              onClick={handleSkipWait}
              title={labels.skipWaitHint}
              aria-label={labels.skipWait}
              disabled={isSkipping}
            >
              <FastForward size={12} aria-hidden="true" />
              <span>{labels.skipWait}</span>
            </button>
          ) : null}
          <ShowInTerminalButton message={msg} labels={labels} />
        </>
      }
      open={open}
      onOpenChange={setOpen}
      labels={labels}
    >
      {open ? (
        <ToolCardDetails
          prompt="$ "
          input={msg.content}
          inputCopyLabel={labels.copyCommand}
          result={describeCommandResult(msg, labels)}
          output={output}
          labels={labels}
        />
      ) : (
        <ToolCardExcerpt
          prompt="$ "
          input={intent ? msg.content : ''}
          output={output}
          totalLineCount={getExcerptedLineCount(msg)}
          labels={labels}
        />
      )}
    </ToolCard>
  )
})

export const ToolCallBanner = observer(({
  msg,
  labels,
  expanded: expandedProp,
  onExpandedChange,
}: {
  msg: ChatMessage
  labels: ToolCallLabels
  expanded?: boolean
  onExpandedChange?: (nextValue: boolean) => void
}) => {
  const [open, setOpen] = useControllableBoolean(
    expandedProp,
    false,
    onExpandedChange,
  )
  const toolName = msg.metadata?.toolName || labels.toolCall
  const output = useDisplayOutput(msg)
  const tone = getSeamlessStepTone(msg)
  const readsCommand = describesCommand(msg)
  const status = readsCommand
    ? commandStatusNote(getCommandPresentation(msg), labels)
    : tone === 'error'
      ? labels.states.failed
      : ''
  return (
    <ToolCard
      kind="tool-call"
      tone={tone}
      icon={<ToolIcon tone={tone} />}
      title={<code>{toolName}</code>}
      label={status ? `${toolName} (${status})` : toolName}
      note={status ? <strong>{status}</strong> : null}
      actions={
        readsCommand ? <ShowInTerminalButton message={msg} labels={labels} /> : null
      }
      open={open}
      onOpenChange={setOpen}
      labels={labels}
    >
      {open ? (
        <ToolCardDetails
          input={msg.content}
          inputCopyLabel={labels.copyInput}
          result={readsCommand ? describeCommandResult(msg, labels) : undefined}
          output={output}
          labels={labels}
        />
      ) : (
        <ToolCardExcerpt
          input={msg.content}
          output={output}
          totalLineCount={getExcerptedLineCount(msg)}
          labels={labels}
        />
      )}
    </ToolCard>
  )
})

const ToolIcon: React.FC<{ tone: ToolCallTone }> = ({ tone }) =>
  tone === 'error' ? (
    <X size={13} strokeWidth={2.6} />
  ) : tone === 'warning' ? (
    <AlertTriangle size={13} />
  ) : (
    <Terminal size={13} />
  )

const FILE_ACTION_ICONS = { created: FilePlus, edited: FilePen, error: FileX }

export const FileEditBanner = observer(({
  msg,
  labels,
  expanded: expandedProp,
  onExpandedChange,
}: {
  msg: ChatMessage
  labels: ToolCallLabels
  expanded?: boolean
  onExpandedChange?: (nextValue: boolean) => void
}) => {
  const [open, setOpen] = useControllableBoolean(
    expandedProp,
    false,
    onExpandedChange,
  )
  const diff = msg.metadata?.diff || ''
  const { items, added, removed } = React.useMemo(() => parseDiff(diff), [diff])
  const action = msg.metadata?.action || 'edited'
  const path = msg.metadata?.filePath || ''
  const message = msg.metadata?.output || msg.content || ''
  // the name stays readable however long the path is: only the folder is cut
  const nameStart = path.replace(/[\\/]+$/, '').search(/[^\\/]*$/)
  const Icon = FILE_ACTION_ICONS[action]
  const actionLabel = labels.fileActions[action]
  return (
    <ToolCard
      kind="file-edit"
      tone={action === 'error' ? 'error' : 'neutral'}
      icon={<Icon size={13} />}
      title={
        <>
          <span className="tool-card-verb">{actionLabel}</span>
          <span className="tool-card-path">
            <span>{path.slice(0, nameStart)}</span>
            <span>{path.slice(nameStart) || labels.unknownFile}</span>
          </span>
        </>
      }
      label={`${actionLabel} ${path}`}
      note={
        diff ? (
          <>
            <span className="diff-count add">+{added}</span>{' '}
            <span className="diff-count del">−{removed}</span>
          </>
        ) : null
      }
      open={open}
      onOpenChange={setOpen}
      labels={labels}
    >
      {open ? (
        diff ? (
          <div className="tool-card-output diff-view">
            {items.map((item, idx) => (
              <div key={`${idx}-${item.kind}`} className={`diff-line ${item.kind}`}>
                {item.text}
              </div>
            ))}
          </div>
        ) : (
          <ToolCardDetails
            input=""
            inputCopyLabel={labels.copyInput}
            output={message}
            labels={labels}
          />
        )
      ) : action === 'error' ? (
        <ToolCardExcerpt input="" output={message} labels={labels} />
      ) : null}
    </ToolCard>
  )
})

interface SubToolBannerProps {
  msg: ChatMessage
  expanded?: boolean
  onExpandedChange?: (nextValue: boolean) => void
  forceExpanded?: boolean
  lockExpanded?: boolean
  variant?: 'default' | 'reasoning' | 'compaction'
  disableExpand?: boolean
  hideContent?: boolean
  hideHint?: boolean
}

export const SubToolBanner = observer(({
  msg,
  expanded: expandedProp,
  onExpandedChange,
  forceExpanded = false,
  lockExpanded = false,
  variant = 'default',
  disableExpand = false,
  hideContent = false,
  hideHint = false
}: SubToolBannerProps) => {
  const [expanded, setExpanded] = useControllableBoolean(
    expandedProp,
    forceExpanded && !disableExpand,
    onExpandedChange,
  )
  const fullTitle = msg.metadata?.subToolTitle || 'Sub Tool'
  const maxLen = 40
  const renderTitle = (text: string) => {
    if (text.length <= maxLen) return text

    // Prefer keeping a short prefix (e.g. "Read File: ") and ellipsizing the *front* of the remainder,
    // so the filename at the end stays visible.
    const sepIdx = text.indexOf(': ')
    const hasPrefix = sepIdx !== -1 && sepIdx <= 16 // avoid treating long strings as prefix
    const prefix = hasPrefix ? text.slice(0, sepIdx + 2) : ''
    const rest = hasPrefix ? text.slice(sepIdx + 2) : text

    const ellipsis = '...'
    const available = Math.max(0, maxLen - prefix.length - ellipsis.length)
    if (available === 0) {
      return ellipsis + rest.slice(Math.max(0, rest.length - maxLen + ellipsis.length))
    }
    return prefix + ellipsis + rest.slice(Math.max(0, rest.length - available))
  }

  const title = renderTitle(fullTitle)
  const hint = msg.metadata?.subToolHint
  const level = msg.metadata?.subToolLevel || 'info'
  const shouldSweepTitle = (variant === 'reasoning' || variant === 'compaction') && !!msg.streaming
  const { ref, isSelected, setSelected } = useBannerSelection<HTMLDivElement>()

  React.useEffect(() => {
    if (disableExpand) {
      setExpanded(false)
      return
    }
    if (forceExpanded) setExpanded(true)
  }, [disableExpand, forceExpanded])

  const handleHeaderClick = () => {
    setSelected(true)
    if (lockExpanded || disableExpand) return
    setExpanded(!expanded)
  }

  return (
    <div
      ref={ref}
      className={`message-banner subtool ${level === 'warning' ? 'warning' : 'info'} ${level === 'error' ? 'error' : ''} ${variant === 'reasoning' ? 'reasoning' : ''} ${variant === 'compaction' ? 'compaction' : ''} ${shouldSweepTitle ? 'title-sweep' : ''} ${isSelected ? 'is-scroll-active' : ''}`}
      onClick={() => setSelected(true)}
      title={fullTitle.length > 30 ? fullTitle : undefined}
    >
      <button
        type="button"
        className="banner-header subtool-header"
        onClick={handleHeaderClick}
        aria-expanded={disableExpand ? undefined : expanded}
      >
        <div className="banner-title subtool-title">
          <span className="banner-type" data-sweep-text={shouldSweepTitle ? title : undefined}>
            {title}
          </span>
          {!hideHint && hint ? <span className="subtool-hint">{hint}</span> : null}
        </div>
        {!disableExpand ? (
          <div className="banner-chevron">
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </div>
        ) : null}
      </button>
      {!hideContent && expanded && (
        <div className="banner-content subtool-content">
          <pre className="cmd-output">{msg.metadata?.output || ''}</pre>
        </div>
      )}
    </div>
  )
})

export const ReasoningBanner = observer(({
  msg,
  expanded,
  onExpandedChange,
}: {
  msg: ChatMessage
  expanded?: boolean
  onExpandedChange?: (nextValue: boolean) => void
}) => {
  const isStreaming = !!msg.streaming
  return (
    <SubToolBanner
      msg={msg}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      forceExpanded={isStreaming}
      lockExpanded={isStreaming}
      variant="reasoning"
    />
  )
})

export const CompactionBanner = observer(({ msg }: { msg: ChatMessage }) => {
  return (
    <SubToolBanner
      msg={msg}
      variant="compaction"
      disableExpand
      hideContent
      hideHint
      lockExpanded
    />
  )
})

/** Whether the element has more text than it shows. */
const useIsCut = <T extends HTMLElement>(text: string) => {
  const ref = React.useRef<T | null>(null)
  const [isCut, setIsCut] = React.useState(false)
  React.useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => setIsCut(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])
  return { ref, isCut }
}

/**
 * A command waiting for the user's decision. What will run is always shown in full before it can be allowed: the
 * intent below it is the model's own claim, named as such, and never takes the command's place.
 */
export const AskBanner = observer(
  ({
    msg,
    labels,
    expanded: expandedProp,
    onExpandedChange,
    onDecision,
    onRequestFullMessage,
    decisionLabels,
  }: {
    msg: ChatMessage
    labels: ToolCallLabels
    expanded?: boolean
    onExpandedChange?: (nextValue: boolean) => void
    onDecision: (messageId: string, decision: 'allow' | 'deny') => Promise<void>
    onRequestFullMessage: () => Promise<readonly unknown[]>
    decisionLabels: { allow: string; deny: string; allowed: string; denied: string }
  }) => {
    const { decision, tabName, toolName, intent } = msg.metadata || {}
    const isInput = toolName === 'write_stdin'
    const command = isInput
      ? describeTerminalInput(msg.content)
      : revealHiddenCharacters(msg.content)
    // a very long command arrives cut (its middle is missing) and is loaded whole here
    const isIncomplete = msg.deferredPayload?.fields.includes('content') === true
    const [loadFailed, setLoadFailed] = React.useState(false)
    const [isAnswering, setIsAnswering] = React.useState(false)
    const { ref: commandRef, isCut } = useIsCut<HTMLPreElement>(command)
    const [open, setOpen] = useControllableBoolean(
      expandedProp,
      false,
      onExpandedChange,
    )

    const loadWhole = async () => {
      setLoadFailed(false)
      try {
        const loaded = await onRequestFullMessage()
        // nothing came, and nothing says why
        if (loaded.length === 0) setLoadFailed(true)
      } catch (error) {
        console.warn('Failed to load the whole command:', error)
        setLoadFailed(true)
      }
    }
    const answer = async (decision: 'allow' | 'deny') => {
      setIsAnswering(true)
      await onDecision(msg.id, decision)
      setIsAnswering(false)
    }

    React.useEffect(() => {
      if (isIncomplete && !decision) void loadWhole()
      // eslint-disable-next-line react-hooks/exhaustive-deps -- once per message, not per render of its parent
    }, [isIncomplete, msg.id])

    if (decision) {
      const status = {
        allow: decisionLabels.allowed,
        deny: decisionLabels.denied,
        unanswered: labels.approval.unanswered,
      }[decision]
      return (
        <ToolCard
          kind="ask"
          tone={decision === 'allow' ? 'neutral' : decision === 'deny' ? 'error' : 'warning'}
          icon={
            decision === 'allow' ? <Check size={13} strokeWidth={2.6} /> : <Ban size={13} />
          }
          title={
            <code>
              {isInput ? <TerminalInputText input={msg.content} labels={labels} /> : command}
            </code>
          }
          label={`${status}: ${command}`}
          note={<strong>{status}</strong>}
          open={open}
          onOpenChange={setOpen}
          labels={labels}
        >
          {open ? (
            <ToolCardDetails
              input={command}
              inputCopyLabel={labels.copyCommand}
              output=""
              labels={labels}
            />
          ) : null}
        </ToolCard>
      )
    }

    return (
      <div className="approval-card" role="group" aria-label={labels.approval.title}>
        <div className="approval-card-header">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>
            {isInput ? labels.approval.inputTitle : labels.approval.title}
          </span>
          {tabName ? (
            <span className="tool-card-tab" title={tabName}>
              {tabName}
            </span>
          ) : null}
        </div>
        <pre
          ref={commandRef}
          className="approval-card-command"
          tabIndex={0}
          role="region"
          aria-label={isInput ? labels.details.input : labels.details.command}
        >
          {isInput ? <TerminalInputText input={msg.content} labels={labels} /> : command}
        </pre>
        {isIncomplete || isCut ? (
          <div className="approval-card-hint" role="status">
            {!isIncomplete
              ? labels.approval.length(command.length, command.split('\n').length)
              : loadFailed
                ? labels.approval.loadFailed
                : labels.approval.loading}
            {isIncomplete && loadFailed ? (
              <button type="button" onClick={() => void loadWhole()}>
                {labels.approval.retry}
              </button>
            ) : null}
          </div>
        ) : null}
        {intent ? (
          <div className="approval-card-intent">
            {labels.approval.intent} <bdi>{revealHiddenCharacters(intent)}</bdi>
          </div>
        ) : null}
        <div className="approval-card-actions">
          <button
            type="button"
            onClick={() => void answer('deny')}
            disabled={isAnswering}
          >
            {decisionLabels.deny}
          </button>
          <button
            type="button"
            className="is-allow"
            onClick={() => void answer('allow')}
            disabled={isIncomplete || isAnswering}
          >
            {decisionLabels.allow}
          </button>
        </div>
      </div>
    )
  }
)

export const AlertBanner = observer(({ 
  msg,
  onRemove,
  showDetails: showDetailsProp,
  onShowDetailsChange,
}: { 
  msg: ChatMessage,
  onRemove?: () => void
  showDetails?: boolean
  onShowDetailsChange?: (nextValue: boolean) => void
}) => {
  const isError = msg.type === 'error'
  const isRetry = msg.type === 'alert' && msg.metadata?.subToolLevel === 'info'
  const label = isError ? 'ERROR' : isRetry ? 'RETRYING' : 'ALERT'
  const [showDetails, setShowDetails] = useControllableBoolean(
    showDetailsProp,
    false,
    onShowDetailsChange,
  )

  return (
    <>
      <div className={`message-banner alert ${isError ? 'is-error' : ''} ${isRetry ? 'is-retry' : ''}`}>
        <div className="alert-head">
          <div className="banner-icon">
            {isError ? <XCircle size={14} /> : isRetry ? <Loader2 size={14} className="spin" /> : <AlertTriangle size={14} />}
          </div>
          <div className="banner-title">
            <span className="banner-type">{label}</span>
          </div>
          <div className="banner-actions">
            {!isRetry && onRemove && msg.metadata?.subToolLevel !== 'info' && (
              <button 
                className="banner-close-btn" 
                onClick={(e) => {
                  e.stopPropagation()
                  onRemove()
                }}
              >
                <XCircle size={14} />
              </button>
            )}
          </div>
        </div>
        <div className="alert-body" onClick={() => isError && msg.metadata?.details && setShowDetails(true)}>
          <div className="alert-content">{msg.content}</div>
          {isError && msg.metadata?.details && (
            <div className="alert-hint">Click to see details</div>
          )}
        </div>
      </div>

      {showDetails && createPortal(
        <div className="gyshell-modal-overlay" onClick={() => setShowDetails(false)}>
          <div className="gyshell-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Error Details</h3>
              <button className="modal-close-btn" onClick={() => setShowDetails(false)}><XCircle size={20} /></button>
            </div>
            <div className="modal-body">
              <pre className="error-details-pre">{msg.metadata?.details}</pre>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
})

// ─── Seamless mode components ────────────────────────────────────────────────

const getSeamlessStateMark = (
  tone: ToolCallTone,
  isStreaming: boolean,
): string => {
  if (isStreaming) return '…'
  return tone === 'neutral' ? '✓' : '!'
}

const getCompactDetailPreview = (content: string): string => {
  const preview = sliceFromStartAtUnicodeBoundary(content, 320)
  const compact = preview.replace(/\s+/g, ' ').trim()
  if (compact.length <= 88) return compact
  return `${sliceFromStartAtUnicodeBoundary(compact, 87).trimEnd()}…`
}

type ExpandedKeySetter = (
  updater: (current: ReadonlySet<string>) => Set<string>,
) => void

const useControllableStringSet = (
  value: readonly string[] | undefined,
  onChange: ((nextValue: string[]) => void) | undefined,
): [ReadonlySet<string>, ExpandedKeySetter] => {
  const [internalValue, setInternalValue] = React.useState<Set<string>>(
    () => new Set(value),
  )
  const controlledValue = React.useMemo(
    () => (value === undefined ? null : new Set(value)),
    [value],
  )
  const currentValue = controlledValue ?? internalValue
  const setValue = React.useCallback<ExpandedKeySetter>(
    (updater) => {
      const nextValue = updater(currentValue)
      if (controlledValue === null) setInternalValue(nextValue)
      onChange?.([...nextValue])
    },
    [controlledValue, currentValue, onChange],
  )

  return [currentValue, setValue]
}

const toggleExpandedKey = (
  setter: ExpandedKeySetter,
  key: string,
): void => {
  setter((current) => {
    const next = new Set(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
}

const clearExpandedDetailScope = (
  setter: ExpandedKeySetter,
  scopeId: string,
): void => {
  const prefix = `${scopeId}:`
  setter(
    (current) =>
      new Set([...current].filter((detailId) => !detailId.startsWith(prefix))),
  )
}

const SeamlessStepDetails = ({
  scopeId,
  details,
  result,
  labels,
  expandedDetailIds,
  onToggleDetail,
}: {
  scopeId: string
  details: readonly SeamlessStepDetail[]
  result: string | undefined
  labels: ToolCallLabels
  expandedDetailIds: ReadonlySet<string>
  onToggleDetail: (detailId: string) => void
}) => {
  const contentIdPrefix = React.useId()
  if (details.length === 0 && !result) return null

  return (
    <div className="stg-detail-list">
      {details.map((detail, index) => {
        const detailId = `${scopeId}:${detail.key}`
        const isExpanded = expandedDetailIds.has(detailId)
        const contentId = `${contentIdPrefix}-${index}`
        const label = labels.details[detail.label]
        return (
          <div key={detail.key} className="stg-detail">
            <button
              type="button"
              className="stg-detail-toggle"
              onClick={() => onToggleDetail(detailId)}
              aria-expanded={isExpanded}
              aria-controls={contentId}
              title={label}
            >
              <span className="stg-tree-mark" aria-hidden="true">
                {index === details.length - 1 && !result ? '└' : '├'}
              </span>
              <span className="stg-detail-label">{label}</span>
              <span className="stg-detail-preview">
                {getCompactDetailPreview(detail.content)}
              </span>
              {detail.truncated ? (
                <span className="stg-detail-preview-label">{labels.preview}</span>
              ) : null}
              <span className="stg-disclosure" aria-hidden="true">
                {isExpanded ? '▾' : '▸'}
              </span>
            </button>
            {isExpanded ? (
              <pre id={contentId} className="stg-detail-content">
                {detail.content}
              </pre>
            ) : null}
          </div>
        )
      })}
      {result ? (
        <div className="stg-detail stg-detail-result">
          <span className="stg-tree-mark" aria-hidden="true">
            └
          </span>
          <span className="stg-detail-label">{labels.details.result}</span>
          <span>{result}</span>
        </div>
      ) : null}
    </div>
  )
}

/** What a step says besides its title; a command's own state is part of its presentation. */
const getSeamlessStepNote = (
  message: ChatMessage,
  { meta, tone }: SeamlessStepPresentation,
  labels: ToolCallLabels,
): string => {
  if (describesCommand(message)) return meta || ''
  const state = message.streaming
    ? labels.states.running
    : tone === 'error' && !meta
      ? labels.states.failed
      : tone === 'warning'
        ? labels.warning
        : ''
  return [meta, state].filter(Boolean).join(' · ')
}

const SeamlessStepRow = ({
  message,
  labels,
  isLast,
  expanded,
  expandedDetailIds,
  onToggleStep,
  onToggleDetail,
  style,
  onHeightChange,
}: {
  message: ChatMessage
  labels: ToolCallLabels
  isLast: boolean
  expanded: boolean
  expandedDetailIds: ReadonlySet<string>
  onToggleStep: () => void
  onToggleDetail: (detailId: string) => void
  style?: React.CSSProperties
  onHeightChange?: (height: number) => void
}) => {
  const rowRef = React.useRef<HTMLDivElement | null>(null)
  const presentation = buildSeamlessStepPresentation(message, labels)
  const hasDetails =
    presentation.details.length > 0 || presentation.result !== undefined
  const detailsId = React.useId()
  const stepInfo = getSeamlessStepNote(message, presentation, labels)

  React.useLayoutEffect(() => {
    const element = rowRef.current
    if (!element || !onHeightChange) return
    const report = () => onHeightChange(Math.ceil(element.getBoundingClientRect().height))
    report()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [message.id, onHeightChange])

  return (
    <div ref={rowRef} className={`stg-step is-${presentation.tone}`} style={style}>
      <div className="stg-line">
        <button
          type="button"
          className="stg-step-toggle"
          onClick={onToggleStep}
          aria-expanded={hasDetails ? expanded : undefined}
          aria-controls={hasDetails ? detailsId : undefined}
          disabled={!hasDetails}
          title={presentation.fullSummary}
        >
          <span className="stg-tree-mark" aria-hidden="true">
            {isLast ? '└' : '├'}
          </span>
          <span className="stg-step-text">{presentation.summary}</span>
          {stepInfo ? (
            <span className="stg-step-info" title={stepInfo}>
              {stepInfo}
            </span>
          ) : null}
          {hasDetails ? (
            <span className="stg-disclosure" aria-hidden="true">
              {expanded ? '▾' : '▸'}
            </span>
          ) : null}
        </button>
        <ShowInTerminalButton message={message} labels={labels} iconOnly />
      </div>
      {hasDetails && expanded ? (
        <div id={detailsId} className="stg-step-details">
          <SeamlessStepDetails
            scopeId={message.id}
            details={presentation.details}
            result={presentation.result}
            labels={labels}
            expandedDetailIds={expandedDetailIds}
            onToggleDetail={onToggleDetail}
          />
        </div>
      ) : null}
    </div>
  )
}

const SEAMLESS_VIRTUAL_STEP_THRESHOLD = 240
const SEAMLESS_VIRTUAL_STEP_HEIGHT = 20
const SEAMLESS_VIRTUAL_OVERSCAN_PX = 500

interface SeamlessStepListProps {
  messages: ChatMessage[]
  labels: ToolCallLabels
  expandedStepIds: ReadonlySet<string>
  expandedDetailIds: ReadonlySet<string>
  onToggleStep: (message: ChatMessage, expanded: boolean) => void
  onToggleDetail: (detailId: string) => void
  onRequestFullMessages?: (messageIds: string[]) => Promise<unknown>
}

const SeamlessVirtualStepList = ({
  messages,
  labels,
  expandedStepIds,
  expandedDetailIds,
  onToggleStep,
  onToggleDetail,
  onRequestFullMessages,
}: SeamlessStepListProps) => {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const measuredHeightsRef = React.useRef(new Map<string, number>())
  const frameRef = React.useRef<number | null>(null)
  const [layoutVersion, setLayoutVersion] = React.useState(0)
  const [viewport, setViewport] = React.useState({ top: 0, bottom: 800 })

  const layout = React.useMemo(() => {
    const offsets: number[] = []
    const heights: number[] = []
    let totalHeight = 0
    messages.forEach((message) => {
      offsets.push(totalHeight)
      const height =
        measuredHeightsRef.current.get(message.id) ?? SEAMLESS_VIRTUAL_STEP_HEIGHT
      heights.push(height)
      totalHeight += height
    })
    return { offsets, heights, totalHeight }
  }, [layoutVersion, messages])

  const syncViewport = React.useCallback(() => {
    const container = containerRef.current
    if (!container) return
    const scrollParent = container.closest('.panel-body')
    const containerRect = container.getBoundingClientRect()
    const viewportRect = scrollParent?.getBoundingClientRect() ?? {
      top: 0,
      bottom: window.innerHeight,
    }
    const nextTop = Math.max(0, viewportRect.top - containerRect.top)
    const nextBottom = Math.max(
      nextTop,
      Math.min(containerRect.height, viewportRect.bottom - containerRect.top),
    )
    setViewport((current) =>
      Math.abs(current.top - nextTop) < 1 &&
      Math.abs(current.bottom - nextBottom) < 1
        ? current
        : { top: nextTop, bottom: nextBottom },
    )
  }, [])

  const scheduleViewportSync = React.useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      syncViewport()
    })
  }, [syncViewport])

  React.useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const scrollParent = container.closest('.panel-body')
    scheduleViewportSync()
    scrollParent?.addEventListener('scroll', scheduleViewportSync, {
      passive: true,
    })
    window.addEventListener('resize', scheduleViewportSync)
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(scheduleViewportSync)
    observer?.observe(container)
    if (scrollParent) observer?.observe(scrollParent)
    return () => {
      scrollParent?.removeEventListener('scroll', scheduleViewportSync)
      window.removeEventListener('resize', scheduleViewportSync)
      observer?.disconnect()
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [scheduleViewportSync])

  const range = React.useMemo(() => {
    const startBoundary = Math.max(0, viewport.top - SEAMLESS_VIRTUAL_OVERSCAN_PX)
    const endBoundary = viewport.bottom + SEAMLESS_VIRTUAL_OVERSCAN_PX
    let start = 0
    while (
      start < messages.length &&
      layout.offsets[start] + layout.heights[start] <= startBoundary
    ) {
      start += 1
    }
    let end = start
    while (end < messages.length && layout.offsets[end] < endBoundary) {
      end += 1
    }
    return {
      start: Math.min(start, Math.max(0, messages.length - 1)),
      end: Math.max(Math.min(messages.length, end), Math.min(messages.length, start + 1)),
    }
  }, [layout.heights, layout.offsets, messages.length, viewport])

  const visibleMessages = messages.slice(range.start, range.end)
  const summaryCriticalIds = visibleMessages
    .filter(
      (message) =>
        message.payloadState !== 'geometry' &&
        message.deferredPayload?.fields.some(
          (field) => field === 'content' || field === 'diff',
        ),
    )
    .map((message) => message.id)
  const summaryCriticalKey = summaryCriticalIds.join(':')
  React.useEffect(() => {
    if (!summaryCriticalKey || !onRequestFullMessages) return
    void onRequestFullMessages(summaryCriticalIds).catch((error) => {
      console.warn('Failed to hydrate seamless step summaries:', error)
    })
  }, [onRequestFullMessages, summaryCriticalKey])

  return (
    <div
      ref={containerRef}
      style={{ position: 'relative', height: layout.totalHeight }}
    >
      {visibleMessages.map((message, visibleIndex) => {
        const index = range.start + visibleIndex
        const hasDeferredSummary =
          message.payloadState !== 'geometry' &&
          message.deferredPayload?.fields.some(
            (field) => field === 'content' || field === 'diff',
          )
        if (hasDeferredSummary) return null
        const stepExpanded = expandedStepIds.has(message.id)
        return (
          <SeamlessStepRow
            key={message.id}
            message={message}
            labels={labels}
            isLast={index === messages.length - 1}
            expanded={stepExpanded}
            expandedDetailIds={expandedDetailIds}
            style={{
              position: 'absolute',
              top: layout.offsets[index],
              left: 0,
              right: 0,
            }}
            onHeightChange={(height) => {
              const previous =
                measuredHeightsRef.current.get(message.id) ??
                SEAMLESS_VIRTUAL_STEP_HEIGHT
              if (previous === height || height <= 0) return
              measuredHeightsRef.current.set(message.id, height)
              setLayoutVersion((current) => current + 1)
            }}
            onToggleStep={() => onToggleStep(message, stepExpanded)}
            onToggleDetail={onToggleDetail}
          />
        )
      })}
    </div>
  )
}

export const SeamlessToolGroupBanner = observer(
  ({
    messages,
    labels,
    expanded: expandedProp,
    onExpandedChange,
    expandedStepIds: expandedStepIdsProp,
    onExpandedStepIdsChange,
    expandedDetailIds: expandedDetailIdsProp,
    onExpandedDetailIdsChange,
    onRequestFullMessages,
  }: {
    messages: ChatMessage[]
    labels: ToolCallLabels
    expanded?: boolean
    onExpandedChange?: (nextValue: boolean) => void
    expandedStepIds?: readonly string[]
    onExpandedStepIdsChange?: (nextValue: string[]) => void
    expandedDetailIds?: readonly string[]
    onExpandedDetailIdsChange?: (nextValue: string[]) => void
    onRequestFullMessages?: (messageIds: string[]) => Promise<unknown>
  }) => {
    const [expanded, setExpanded] = useControllableBoolean(
      expandedProp,
      false,
      onExpandedChange,
    )
    const [expandedStepIds, setExpandedStepIds] = useControllableStringSet(
      expandedStepIdsProp,
      onExpandedStepIdsChange,
    )
    const [expandedDetailIds, setExpandedDetailIds] = useControllableStringSet(
      expandedDetailIdsProp,
      onExpandedDetailIdsChange,
    )

    const isStreaming = isSeamlessGroupRunning(messages)
    const stepCount = messages.length
    const lastMessage = messages[messages.length - 1]
    const lastStep = lastMessage
      ? buildSeamlessStepPresentation(lastMessage, labels)
      : undefined
    const { tone: headerTone, failedCount } = React.useMemo(
      () => summarizeSeamlessGroup(messages),
      [messages],
    )
    const headerText = lastStep?.summary || labels.working
    // the title is the last step's: what went wrong in an earlier one is said next to it
    const headerInfo = stepCount > 1 ? labels.steps(stepCount) : ''
    const headerIssue =
      stepCount > 1
        ? failedCount > 0
          ? labels.failedSteps(failedCount)
          : ''
        : lastMessage && lastStep
          ? getSeamlessStepNote(lastMessage, lastStep, labels)
          : ''
    const headerStateText = isStreaming
      ? labels.states.running
      : headerTone === 'error'
        ? labels.states.failed
        : headerTone === 'warning'
          ? labels.warning
          : labels.completed
    const canExpand =
      stepCount > 1 ||
      (lastStep?.details.length || 0) > 0 ||
      lastStep?.result !== undefined
    const isExpanded = canExpand && expanded
    const detailsId = React.useId()

    const requestFullMessage = async (message: ChatMessage): Promise<void> => {
      if (!message.deferredPayload?.fields.length || !onRequestFullMessages) return
      try {
        await onRequestFullMessages([message.id])
      } catch (error) {
        console.warn('Failed to hydrate seamless step details:', error)
      }
    }
    const handleStepToggle = async (
      message: ChatMessage,
      stepExpanded: boolean,
    ): Promise<void> => {
      if (!stepExpanded) await requestFullMessage(message)
      if (stepExpanded) {
        clearExpandedDetailScope(setExpandedDetailIds, message.id)
      }
      toggleExpandedKey(setExpandedStepIds, message.id)
    }
    const handleGroupToggle = async (): Promise<void> => {
      if (!canExpand) return
      const nextExpanded = !isExpanded
      if (nextExpanded && stepCount === 1 && lastMessage) {
        await requestFullMessage(lastMessage)
      } else if (nextExpanded && onRequestFullMessages) {
        const summaryMessages = (
          stepCount <= SEAMLESS_VIRTUAL_STEP_THRESHOLD
            ? messages
            : messages.slice(0, 64)
        ).filter(
          (message) =>
            message.payloadState !== 'geometry' &&
            message.deferredPayload?.fields.some(
              (field) => field === 'content' || field === 'diff',
            ),
        )
        if (summaryMessages.length > 0) {
          try {
            await onRequestFullMessages(
              summaryMessages.map((message) => message.id),
            )
          } catch (error) {
            console.warn('Failed to hydrate seamless step summaries:', error)
          }
        }
      }
      if (!nextExpanded) {
        setExpandedStepIds(() => new Set())
        setExpandedDetailIds(() => new Set())
      }
      setExpanded(nextExpanded)
    }

    return (
      <div
        className={`seamless-tool-group is-${headerTone}${isStreaming ? ' is-streaming' : ' is-done'}${stepCount === 1 ? ' is-single' : ''}${isExpanded ? ' is-expanded' : ''}`}
      >
        <div className="stg-line">
          <button
            type="button"
            className="stg-header"
            onClick={() => {
              void handleGroupToggle()
            }}
            aria-expanded={canExpand ? isExpanded : undefined}
            aria-controls={canExpand ? detailsId : undefined}
            aria-label={[headerStateText, headerText, headerInfo, headerIssue]
              .filter(Boolean)
              .join(' · ')}
            disabled={!canExpand}
            title={lastStep?.fullSummary || headerText}
          >
            <span className="stg-state-mark" aria-hidden="true">
              {getSeamlessStateMark(headerTone, isStreaming)}
            </span>
            <span className="stg-title">
              <span>{headerText}</span>
            </span>
            {headerInfo ? <span className="stg-meta">{headerInfo}</span> : null}
            {headerIssue ? (
              <span className="stg-meta is-issue">{headerIssue}</span>
            ) : null}
            {canExpand ? (
              <span className="stg-disclosure" aria-hidden="true">
                {isExpanded ? '▾' : '▸'}
              </span>
            ) : null}
          </button>
          {lastMessage ? (
            <ShowInTerminalButton message={lastMessage} labels={labels} iconOnly />
          ) : null}
        </div>
        {isExpanded && (
          <div
            id={detailsId}
            className={`stg-steps${stepCount === 1 ? ' is-single-detail' : ''}`}
          >
            {stepCount === 1 ? (
              <SeamlessStepDetails
                scopeId={messages[0]?.id || 'single'}
                details={lastStep?.details || []}
                result={lastStep?.result}
                labels={labels}
                expandedDetailIds={expandedDetailIds}
                onToggleDetail={(detailId) =>
                  toggleExpandedKey(setExpandedDetailIds, detailId)
                }
              />
            ) : messages.length > SEAMLESS_VIRTUAL_STEP_THRESHOLD ? (
              <SeamlessVirtualStepList
                messages={messages}
                labels={labels}
                expandedStepIds={expandedStepIds}
                expandedDetailIds={expandedDetailIds}
                onToggleStep={(message, stepExpanded) => {
                  void handleStepToggle(message, stepExpanded)
                }}
                onToggleDetail={(detailId) =>
                  toggleExpandedKey(setExpandedDetailIds, detailId)
                }
                onRequestFullMessages={onRequestFullMessages}
              />
            ) : (
              messages.map((message, index) => {
                const stepExpanded = expandedStepIds.has(message.id)
                return (
                  <SeamlessStepRow
                    key={message.id}
                    message={message}
                    labels={labels}
                    isLast={index === messages.length - 1}
                    expanded={stepExpanded}
                    expandedDetailIds={expandedDetailIds}
                    onToggleStep={() => {
                      void handleStepToggle(message, stepExpanded)
                    }}
                    onToggleDetail={(detailId) =>
                      toggleExpandedKey(setExpandedDetailIds, detailId)
                    }
                  />
                )
              })
            )}
          </div>
        )}
      </div>
    )
  },
)

export const SeamlessOverlayCard = observer(({
  msg,
  labels,
  onAskDecision,
  onRequestFullMessage,
  onRemove,
  askLabels,
  expanded: expandedProp,
  onExpandedChange,
  showDetails: showDetailsProp,
  onShowDetailsChange,
}: {
  msg: ChatMessage
  labels: ToolCallLabels
  onAskDecision: (messageId: string, decision: 'allow' | 'deny') => Promise<void>
  onRequestFullMessage: () => Promise<readonly unknown[]>
  onRemove?: () => void
  askLabels: { allow: string; deny: string; allowed: string; denied: string }
  expanded?: boolean
  onExpandedChange?: (v: boolean) => void
  showDetails?: boolean
  onShowDetailsChange?: (v: boolean) => void
}) => {
  if (msg.type === 'ask') {
    return (
      <div className="seamless-overlay-card seamless-overlay-ask">
        <AskBanner
          msg={msg}
          labels={labels}
          expanded={expandedProp}
          onExpandedChange={onExpandedChange}
          onDecision={onAskDecision}
          onRequestFullMessage={onRequestFullMessage}
          decisionLabels={askLabels}
        />
      </div>
    )
  }
  if (msg.type === 'alert' || msg.type === 'error') {
    return (
      <div className="seamless-overlay-card seamless-overlay-alert">
        <AlertBanner
          msg={msg}
          onRemove={onRemove}
          showDetails={showDetailsProp}
          onShowDetailsChange={onShowDetailsChange}
        />
      </div>
    )
  }
  return null
})
