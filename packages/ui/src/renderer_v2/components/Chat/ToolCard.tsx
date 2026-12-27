import React from 'react'
import { observer } from 'mobx-react-lite'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  SquareTerminal,
} from 'lucide-react'
import type { AppStore } from '../../stores/AppStore'
import type { ChatMessage } from '../../stores/ChatStore'
import type { TerminalCommandTarget } from '../../lib/terminalCommandTarget'
import { copyTextToClipboard, useCopyFeedback } from '../Common/useCopyFeedback'
import {
  getCommandTerminalTarget,
  previewOutput,
  type ToolCallLabels,
  type ToolCallTone,
} from './commandPresentation'
import './toolCard.scss'

/** Marks the card pressed last: only its output scrolls with the wheel, so that scrolling the chat never gets caught. */
export const useBannerSelection = <T extends HTMLElement>() => {
  const ref = React.useRef<T | null>(null)
  const [isSelected, setSelected] = React.useState(false)

  React.useEffect(() => {
    if (!isSelected) return
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (!ref.current?.contains(target)) {
        setSelected(false)
      }
    }
    window.addEventListener('mousedown', handleMouseDown)
    return () => window.removeEventListener('mousedown', handleMouseDown)
  }, [isSelected])

  return { ref, isSelected, setSelected }
}

/**
 * The slim card of a tool call in the classic chat: one header line (state, title, what matters about the result,
 * actions) and a body that shows an excerpt while the card is closed and everything once it is open. A click on the
 * header opens and closes it; a click on the body only opens it, so that an open card's text can be read and selected.
 */
export const ToolCard: React.FC<{
  kind: string
  tone: ToolCallTone
  icon: React.ReactNode
  title: React.ReactNode
  /** The card in words, for screen readers and the tooltip. */
  label: string
  note?: React.ReactNode
  actions?: React.ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  labels: ToolCallLabels
  children?: React.ReactNode
}> = ({
  kind,
  tone,
  icon,
  title,
  label,
  note,
  actions,
  open,
  onOpenChange,
  labels,
  children,
}) => {
  const { ref, isSelected, setSelected } = useBannerSelection<HTMLDivElement>()
  const bodyId = React.useId()
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div
      ref={ref}
      className={`tool-card ${kind} is-${tone}${open ? ' is-open' : ''}${isSelected ? ' is-scroll-active' : ''}`}
      onClick={() => setSelected(true)}
    >
      {/* the whole line is the target of a click; the button inside it is what the keyboard reaches */}
      <div className="tool-card-header" onClick={() => onOpenChange(!open)}>
        <button
          type="button"
          className="tool-card-toggle"
          aria-expanded={open}
          aria-controls={children ? bodyId : undefined}
          aria-label={label}
          title={label}
        >
          <span className="tool-card-icon" aria-hidden="true">
            {icon}
          </span>
          <span className="tool-card-title">{title}</span>
        </button>
        {note ? <span className="tool-card-note">{note}</span> : null}
        {actions}
        <span
          className="tool-card-chevron"
          title={open ? labels.closeDetails : labels.openDetails}
          aria-hidden="true"
        >
          <Chevron size={13} />
        </span>
      </div>
      {children ? (
        <div
          id={bodyId}
          className="tool-card-body"
          onClick={() => {
            if (!open && window.getSelection()?.isCollapsed !== false) {
              onOpenChange(true)
            }
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

/**
 * What a closed card shows below its header: one line of what was run (a command below its intent), and the last lines
 * of the output, one row each, with the number of lines left out above them.
 */
export const ToolCardExcerpt: React.FC<{
  prompt?: string
  input: string
  output: string
  /** Lines of the whole output, when `output` is only an excerpt of it. */
  totalLineCount?: number
  labels: ToolCallLabels
}> = ({ prompt, input, output, totalLineCount = 0, labels }) => {
  const { lines, hiddenCount } = React.useMemo(
    () => previewOutput(output),
    [output],
  )
  return (
    <>
      {input.trim() ? (
        <div className="tool-card-line">
          {prompt ? <span aria-hidden="true">{prompt}</span> : null}
          {input}
        </div>
      ) : null}
      {hiddenCount > 0 ? (
        <div className="tool-card-fold">
          {labels.earlierLines(
            Math.max(hiddenCount, totalLineCount - lines.length),
          )}
        </div>
      ) : null}
      {lines.length > 0 ? (
        <pre className="tool-card-preview">
          {lines.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
        </pre>
      ) : null}
    </>
  )
}

const CopyTextButton: React.FC<{
  text: string
  label: string
  copiedLabel: string
}> = ({ text, label, copiedLabel }) => {
  const { copiedKey, markCopied } = useCopyFeedback()
  const shownLabel = copiedKey ? copiedLabel : label
  return (
    <button
      type="button"
      className="tool-card-copy"
      title={shownLabel}
      aria-label={shownLabel}
      disabled={!text}
      onClick={async () => {
        if (await copyTextToClipboard(text)) markCopied(label)
      }}
    >
      {copiedKey ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )
}

/** An opened card's whole text: what was run, what is known about the result, and the output. */
export const ToolCardDetails: React.FC<{
  prompt?: string
  input: string
  inputCopyLabel: string
  result?: string
  output: string
  labels: ToolCallLabels
}> = ({ prompt, input, inputCopyLabel, result, output, labels }) => (
  <>
    {input ? (
      <div className="tool-card-input">
        <pre>
          {prompt ? <span aria-hidden="true">{prompt}</span> : null}
          {input}
        </pre>
        <CopyTextButton
          text={input}
          label={inputCopyLabel}
          copiedLabel={labels.copied}
        />
      </div>
    ) : null}
    {result || output ? (
      <div className="tool-card-result">
        <span>{result}</span>
        <CopyTextButton
          text={output}
          label={labels.copyOutput}
          copiedLabel={labels.copied}
        />
      </div>
    ) : null}
    {output ? (
      <pre
        className="tool-card-output"
        tabIndex={0}
        role="region"
        aria-label={labels.details.output}
      >
        {output}
      </pre>
    ) : null}
  </>
)

/** What a chat panel offers its rows that lead to a terminal. */
export interface ChatTerminalActions {
  store: AppStore
  showCommand: (target: TerminalCommandTarget) => void
}

/** Provided by a chat panel around its transcript and its approval cards. */
export const ChatTerminalContext =
  React.createContext<ChatTerminalActions | null>(null)

/**
 * The tab a command ran in, as the way to it: brings the tab up and shows the command there. Plain text, or nothing
 * where there is no room for it, when there is nothing to show: the tab is closed, or the command never ran.
 */
export const ShowInTerminalButton = observer(
  ({
    message,
    labels,
    iconOnly = false,
  }: {
    message: ChatMessage
    labels: ToolCallLabels
    iconOnly?: boolean
  }) => {
    const terminals = React.useContext(ChatTerminalContext)
    const target = getCommandTerminalTarget(message)
    const tab = target
      ? terminals?.store.terminalTabs.find(
          (entry) => entry.id === target.terminalId,
        )
      : undefined
    if (!terminals || !target || !tab) {
      const { tabName } = message.metadata || {}
      return tabName && !iconOnly ? (
        <span className="tool-card-tab" title={tabName}>
          {tabName}
        </span>
      ) : null
    }
    const label = labels.showInTerminal(tab.title)
    return (
      <button
        type="button"
        className={`show-in-terminal${iconOnly ? ' is-icon-only' : ''}`}
        title={label}
        aria-label={label}
        // A message being written keeps the keyboard. From elsewhere the button takes it: the terminal that has it
        // may be hidden by the jump, and the keyboard would be nowhere.
        onMouseDown={(event) => {
          const chatPanel = event.currentTarget.closest('.panel-chat')
          if (chatPanel?.contains(document.activeElement)) event.preventDefault()
        }}
        onClick={(event) => {
          event.stopPropagation()
          terminals.showCommand(target)
        }}
      >
        <SquareTerminal size={12} aria-hidden="true" />
        {iconOnly ? null : <span>{tab.title}</span>}
      </button>
    )
  },
)
