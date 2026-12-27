import type { ChatMessage, ChatSession } from '../../stores/ChatStore'
import {
  createChatRowHeightEstimate,
  createFixedChatRowHeightEstimate,
  type ChatRowHeightEstimate,
} from './chatRowHeightEstimate'
import {
  countSeamlessStepRows,
  isSeamlessGroupRunning,
} from './seamlessToolPresentation'

export type ChatVisibleRowKind = 'assistant' | 'user' | 'boundary'

export interface ChatRenderItem {
  id: string
  kind: ChatVisibleRowKind
  heightEstimate: ChatRowHeightEstimate
  mergeWithPreviousAssistant: boolean
  showAssistantRoleLabel: boolean
  showAssistantGroupCopy: boolean
  assistantGroupMessageIds: string[]
  assistantGroupBranchMessageId?: string | null
  /**
   * The branch target's cloned prefix still has a running command: the backend
   * refuses that cut until the command settles.
   */
  assistantGroupBranchBlockedByRunningCommand?: boolean
  // Seamless mode: when set, this item represents a group of tool-call messages
  seamlessGroupMessageIds?: string[]
  // Seamless mode: true if any message in the group is currently streaming
  seamlessGroupStreaming?: boolean
}

type RowDisplayKind = ChatVisibleRowKind | 'hidden'

interface VisibleRow {
  id: string
  kind: ChatVisibleRowKind
  msg: ChatMessage
}

const SPECIAL_ASSISTANT_TYPES: ReadonlySet<ChatMessage['type']> = new Set([
  'command',
  'tool_call',
  'file_edit',
  'sub_tool',
  'reasoning',
  'compaction',
  'ask',
  'alert',
  'error',
])

// Message types that are grouped into a single seamless tool-activity banner
const SEAMLESS_TOOL_TYPES: ReadonlySet<ChatMessage['type']> = new Set([
  'command',
  'tool_call',
  'file_edit',
  'sub_tool',
])

const SEAMLESS_COLLAPSED_ESTIMATED_HEIGHT = 38
const SEAMLESS_DISCLOSURE_ROW_ESTIMATED_HEIGHT = 22
const SEAMLESS_EXPANDED_VERTICAL_CHROME = 12
const EMPTY_EXPANDED_ITEM_IDS: ReadonlySet<string> = new Set()

const estimateExpandedSeamlessGroupHeight = (
  messages: readonly ChatMessage[],
): number => {
  const disclosureRowCount =
    messages.length === 1
      ? countSeamlessStepRows(messages[0])
      : messages.length
  return (
    SEAMLESS_COLLAPSED_ESTIMATED_HEIGHT +
    SEAMLESS_EXPANDED_VERTICAL_CHROME +
    disclosureRowCount * SEAMLESS_DISCLOSURE_ROW_ESTIMATED_HEIGHT
  )
}

const isCompletedWhitespaceAssistantText = (message: ChatMessage): boolean =>
  message.role === 'assistant' &&
  message.type === 'text' &&
  message.streaming !== true &&
  !/\S/.test(String(message.content || ''))

/** Something waits for the user's answer to it. */
const isOpenQuestion = (message: ChatMessage): boolean =>
  message.type === 'ask' && !message.metadata?.decision

const isSeamlessOverlayMessage = (
  message: ChatMessage,
  lastMessageId: string | null,
): boolean => {
  if (isOpenQuestion(message) || message.type === 'error') return true
  if (message.type === 'alert') {
    if (message.metadata?.subToolLevel === 'info') {
      return message.id === lastMessageId
    }
    return true
  }
  return false
}

const isHiddenTailMessage = (message: ChatMessage): boolean =>
  message.type === 'tokens_count' || isCompletedWhitespaceAssistantText(message)

const findNextNonBoundaryVisibleRow = (
  rows: readonly VisibleRow[],
  startIndex: number,
): VisibleRow | undefined => {
  for (let index = startIndex; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.kind !== 'boundary') return row
  }
  return undefined
}

export const resolveSeamlessOverlayMessages = (
  session: ChatSession | null,
): ChatMessage[] => {
  if (!session) return []

  const lastMessageId =
    session.messageIds.length > 0
      ? session.messageIds[session.messageIds.length - 1]
      : null
  const overlayMessages: ChatMessage[] = []
  // Alerts float while they are the last thing said. A question floats until it is answered: another command of the
  // same step may go on meanwhile and add its rows after it.
  let isTail = true
  for (let index = session.messageIds.length - 1; index >= 0; index -= 1) {
    const messageId = session.messageIds[index]
    const message = session.messagesById.get(messageId)
    if (!message) continue
    if (message.role === 'user' && message.metadata?.inputKind !== 'inserted') break
    if (isHiddenTailMessage(message)) continue
    isTail &&= isSeamlessOverlayMessage(message, lastMessageId)
    if (isTail || isOpenQuestion(message)) overlayMessages.unshift(message)
  }

  return overlayMessages
}

const getRowDisplayKind = (
  session: ChatSession,
  messageId: string,
  lastMessageId: string | null,
): RowDisplayKind => {
  const candidate = session.messagesById.get(messageId)
  if (!candidate) return 'hidden'
  if (candidate.type === 'tokens_count') return 'hidden'
  if (candidate.type === 'compaction_boundary') return 'boundary'
  if (candidate.role === 'user') return 'user'
  if (isCompletedWhitespaceAssistantText(candidate)) return 'hidden'

  const isLastInSession = lastMessageId === messageId
  const isRetryHint =
    candidate.type === 'alert' && candidate.metadata?.subToolLevel === 'info'
  if (isRetryHint && !isLastInSession) return 'hidden'
  if (
    (candidate.type === 'reasoning' || candidate.type === 'compaction') &&
    !isLastInSession
  ) {
    return 'hidden'
  }
  if (SPECIAL_ASSISTANT_TYPES.has(candidate.type)) return 'assistant'
  return candidate.role === 'assistant' ? 'assistant' : 'hidden'
}

/**
 * An assistant run owns its turn's copy/branch controls once the turn's output
 * has ended: a later user row started a new turn, or the run ends the
 * transcript and the session stopped thinking. Row-level streaming or running
 * states never gate the controls: an interrupted or background row may keep
 * them, and the backend validates a branch cut itself.
 */
const isTurnTailComplete = (
  nextVisibleRow: VisibleRow | undefined,
  isThinking: boolean,
): boolean =>
  nextVisibleRow?.kind === 'user' || (!nextVisibleRow && !isThinking)

/** A command the backend's branch validation treats as unsettled (UIHistoryService.validateBranchFromMessage). */
const isUnsettledCommand = (message: ChatMessage): boolean =>
  message.type === 'command' &&
  (message.streaming === true ||
    message.metadata?.commandOutput?.executionState === 'running')

/** The run's last row a branch can start from: system rows (ask/alert/error) are not branch targets. */
const resolveBranchTargetId = (rows: readonly VisibleRow[]): string | null => {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].msg.role !== 'system') return rows[index].id
  }
  return null
}

const hasAssistantItemInCurrentTurn = (
  items: readonly ChatRenderItem[],
): boolean => {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].kind === 'user' || items[index].kind === 'boundary') {
      return false
    }
    if (items[index].kind === 'assistant') return true
  }
  return false
}

export const buildChatRenderItems = (
  session: ChatSession | null,
  isThinking: boolean,
  displayMode: 'classic' | 'seamless' = 'classic',
  expandedItemIds: ReadonlySet<string> =
    EMPTY_EXPANDED_ITEM_IDS,
): ChatRenderItem[] => {
  if (!session) return []

  const visibleRows: VisibleRow[] = []
  const lastMessageId =
    session.messageIds.length > 0
      ? session.messageIds[session.messageIds.length - 1]
      : null

  session.messageIds.forEach((messageId) => {
    const msg = session.messagesById.get(messageId)
    if (!msg) return

    // In seamless mode, overlay types (ask/alert/error) are shown in the
    // floating overlay above the input area, not inline in the message list.
    if (
      displayMode === 'seamless' &&
      isSeamlessOverlayMessage(msg, lastMessageId)
    ) {
      return
    }

    const kind = getRowDisplayKind(session, messageId, lastMessageId)
    if (kind === 'hidden') return

    visibleRows.push({
      id: messageId,
      kind,
      msg,
    })
  })

  const items: ChatRenderItem[] = []
  // A branch clones every message up to its target; a command still running in
  // that prefix makes the backend refuse the cut. The controls stay visible and
  // say why instead.
  let prefixHasUnsettledCommand = false
  let visibleIndex = 0
  while (visibleIndex < visibleRows.length) {
    const row = visibleRows[visibleIndex]
    if (row.kind !== 'assistant') {
      items.push({
        id: row.id,
        kind: row.kind,
        heightEstimate: createChatRowHeightEstimate(row.msg, row.kind),
        mergeWithPreviousAssistant: false,
        showAssistantRoleLabel: false,
        showAssistantGroupCopy: false,
        assistantGroupMessageIds: [],
        assistantGroupBranchMessageId: null,
      })
      visibleIndex += 1
      continue
    }

    // In seamless mode, group consecutive tool-call messages into one render item
    if (displayMode === 'seamless' && SEAMLESS_TOOL_TYPES.has(row.msg.type)) {
      const groupFirstId = row.id
      const groupStart = visibleIndex
      const seamlessGroupMessageIds: string[] = [row.id]
      const seamlessGroupMessages: ChatMessage[] = [row.msg]

      while (
        visibleIndex + 1 < visibleRows.length &&
        visibleRows[visibleIndex + 1].kind === 'assistant' &&
        SEAMLESS_TOOL_TYPES.has(visibleRows[visibleIndex + 1].msg.type)
      ) {
        visibleIndex += 1
        const nextRow = visibleRows[visibleIndex]
        seamlessGroupMessageIds.push(nextRow.id)
        seamlessGroupMessages.push(nextRow.msg)
      }
      const isGroupStreaming = isSeamlessGroupRunning(seamlessGroupMessages)
      prefixHasUnsettledCommand ||= seamlessGroupMessages.some(isUnsettledCommand)

      // Merge if this is not the first assistant item in the turn.
      const prevIsAssistant =
        items.length > 0 && items[items.length - 1].kind === 'assistant'
      const turnAlreadyHasLabel = hasAssistantItemInCurrentTurn(items)

      // A grouped tool activity that ends its turn owns the turn's copy/branch
      // controls, like a trailing text run; otherwise they would vanish
      // whenever a turn ends on a tool call.
      const isTurnTail = isTurnTailComplete(
        findNextNonBoundaryVisibleRow(visibleRows, visibleIndex + 1),
        isThinking,
      )

      items.push({
        id: groupFirstId,
        kind: 'assistant',
        // Restored group state can outlive measured heights across session
        // switches, so estimate the compact first disclosure level until the
        // ResizeObserver reports its real size.
        heightEstimate: createFixedChatRowHeightEstimate(
          expandedItemIds.has(groupFirstId)
            ? estimateExpandedSeamlessGroupHeight(seamlessGroupMessages)
            : SEAMLESS_COLLAPSED_ESTIMATED_HEIGHT,
        ),
        mergeWithPreviousAssistant: prevIsAssistant,
        showAssistantRoleLabel: !turnAlreadyHasLabel,
        showAssistantGroupCopy: isTurnTail,
        assistantGroupMessageIds: isTurnTail
          ? [...seamlessGroupMessageIds]
          : [],
        assistantGroupBranchMessageId: isTurnTail
          ? resolveBranchTargetId(
              visibleRows.slice(groupStart, visibleIndex + 1),
            )
          : null,
        assistantGroupBranchBlockedByRunningCommand:
          isTurnTail && prefixHasUnsettledCommand,
        seamlessGroupMessageIds,
        seamlessGroupStreaming: isGroupStreaming,
      })

      visibleIndex += 1
      continue
    }

    const runStart = visibleIndex
    const assistantGroupMessageIds: string[] = [row.id]
    while (
      visibleIndex + 1 < visibleRows.length &&
      visibleRows[visibleIndex + 1].kind === 'assistant' &&
      // In seamless mode, don't extend a run into tool types (they're grouped separately)
      !(
        displayMode === 'seamless' &&
        SEAMLESS_TOOL_TYPES.has(visibleRows[visibleIndex + 1].msg.type)
      )
    ) {
      visibleIndex += 1
      assistantGroupMessageIds.push(visibleRows[visibleIndex].id)
    }

    const runEnd = visibleIndex
    for (let index = runStart; index <= runEnd; index += 1) {
      prefixHasUnsettledCommand ||= isUnsettledCommand(visibleRows[index].msg)
    }
    const canShowGroupCopy = isTurnTailComplete(
      findNextNonBoundaryVisibleRow(visibleRows, runEnd + 1),
      isThinking,
    )
    const branchTargetMessageId = canShowGroupCopy
      ? resolveBranchTargetId(visibleRows.slice(runStart, runEnd + 1))
      : null

    let turnAlreadyHasLabel = hasAssistantItemInCurrentTurn(items)
    for (let index = runStart; index <= runEnd; index += 1) {
      const assistantRow = visibleRows[index]
      const prevIsAssistant =
        items.length > 0 && items[items.length - 1].kind === 'assistant'
      const showAssistantRoleLabel = !turnAlreadyHasLabel
      if (showAssistantRoleLabel) turnAlreadyHasLabel = true

      items.push({
        id: assistantRow.id,
        kind: assistantRow.kind,
        heightEstimate: createChatRowHeightEstimate(
          assistantRow.msg,
          assistantRow.kind,
          expandedItemIds.has(assistantRow.id),
        ),
        mergeWithPreviousAssistant: prevIsAssistant,
        showAssistantRoleLabel,
        showAssistantGroupCopy: canShowGroupCopy && index === runEnd,
        assistantGroupMessageIds:
          canShowGroupCopy && index === runEnd ? assistantGroupMessageIds : [],
        assistantGroupBranchMessageId:
          canShowGroupCopy && index === runEnd ? branchTargetMessageId : null,
        assistantGroupBranchBlockedByRunningCommand:
          canShowGroupCopy && index === runEnd && prefixHasUnsettledCommand,
      })
    }

    visibleIndex += 1
  }

  return items
}
