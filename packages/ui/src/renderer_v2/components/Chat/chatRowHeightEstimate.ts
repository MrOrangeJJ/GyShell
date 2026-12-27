import type { ChatMessage } from '../../stores/ChatStore'
import {
  extractCommandOutputDisplayText,
  type ChatMessageGeometry,
  type ChatTextGeometryShape,
} from '@gyshell/shared'
import { resolveOutputPreviewRows } from './commandPresentation'

export type ChatEstimatedRowKind = 'assistant' | 'user' | 'boundary'

export const DEFAULT_CHAT_ESTIMATE_VIEWPORT_WIDTH = 720

const MIN_CHAT_ROW_HEIGHT = 30
const CHAT_ROW_HORIZONTAL_PADDING = 32
const ESTIMATED_MONOSPACE_CHARACTER_WIDTH = 6.5
const ESTIMATED_TEXT_LINE_HEIGHT = 20
const ESTIMATED_BLANK_LINE_HEIGHT = 7
const ESTIMATED_ASSISTANT_TEXT_ROW_CHROME = 8
const ESTIMATED_USER_TEXT_ROW_CHROME = 72
const ESTIMATED_ASSISTANT_ROLE_LABEL_HEIGHT = 22
const ESTIMATED_ASSISTANT_ACTIONS_HEIGHT = 26
const ESTIMATED_IMAGE_STRIP_HEIGHT = 64
// an inline reply image (max 360px tall) with its caption
const ESTIMATED_REPLY_IMAGE_HEIGHT = 200
// an image that is a link's content: mostly small badges
const ESTIMATED_LINKED_IMAGE_HEIGHT = 24
const MARKDOWN_IMAGE_PATTERN = /(\[)?!\[[^\]\n]*\]\(/g
const FENCED_CODE_PATTERN = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm

/** Room reserved for the images of a reply (code blocks show image syntax as text). */
const estimateMarkdownImagesHeight = (text: string): number => {
  let height = 0
  for (const match of text.replace(FENCED_CODE_PATTERN, '').matchAll(MARKDOWN_IMAGE_PATTERN)) {
    height += match[1] ? ESTIMATED_LINKED_IMAGE_HEIGHT : ESTIMATED_REPLY_IMAGE_HEIGHT
  }
  return height
}

// A closed tool card has a fixed height for its number of lines (toolCard.scss uses the same numbers): the header, the
// command below an intent, one row per line of the output's excerpt, and the row's own spacing.
const CLOSED_CARD_HEADER_HEIGHT = 28
const CLOSED_CARD_INPUT_LINE_HEIGHT = 17
const CLOSED_CARD_OUTPUT_LINE_HEIGHT = 16
const CLOSED_CARD_BODY_PADDING = 6
const TOOL_ROW_SPACING = 8
const OPEN_CARD_INPUT_LINE_HEIGHT = 17.25
const OPEN_CARD_INPUT_MAX_HEIGHT = 240
const OPEN_CARD_RESULT_LINE_HEIGHT = 27
const OPEN_CARD_OUTPUT_LINE_HEIGHT = 16.7
const OPEN_CARD_OUTPUT_MAX_HEIGHT = 340
const OPEN_CARD_HORIZONTAL_PADDING = 70

const COLLAPSED_SUB_TOOL_ROW_HEIGHT = 30
const STREAMING_REASONING_BANNER_HEIGHT = 160
const COMPACTION_BANNER_HEIGHT = 42
const APPROVAL_CARD_CHROME = 120
const APPROVAL_COMMAND_MAX_HEIGHT = 320
const ALERT_BANNER_HEIGHT = 118
const COMPACTION_BOUNDARY_HEIGHT = 40
const REASONING_ROW_CHROME = 28
const ESTIMATED_BANNER_OUTPUT_LINE_HEIGHT = 16.8

export interface ChatTextHeightBucket {
  characterUnits: number
  lineCount: number
}

export interface ChatTextHeightShape {
  /** Compact [characterUnits, lineCount, ...] histogram pairs. */
  lineBuckets: number[]
  blankLineCount: number
  lineCount?: number
  characterCount?: number
  maxCharacterUnits?: number
}

export interface ChatRowHeightEstimate {
  fixedHeight: number
  textShape: ChatTextHeightShape | null
  outputShape?: ChatTextHeightShape | null
  diffShape?: ChatTextHeightShape | null
  detailsShape?: ChatTextHeightShape | null
  bannerKind?: ChatMessage['type'] | 'boundary' | null
  /** The user opened the card: it shows its whole text. */
  isOpen?: boolean
}

export interface ResolveChatRowHeightEstimateOptions {
  viewportWidth?: number | null
  showAssistantRoleLabel?: boolean
  showAssistantGroupActions?: boolean
}

const normalizeViewportWidth = (
  viewportWidth: number | null | undefined,
): number =>
  Number.isFinite(viewportWidth) &&
  typeof viewportWidth === 'number' &&
  viewportWidth > 0
    ? viewportWidth
    : DEFAULT_CHAT_ESTIMATE_VIEWPORT_WIDTH

const COMMON_MARKDOWN_MARKERS: ReadonlySet<string> = new Set([
  '*',
  '_',
  '`',
  '#',
  '>',
  '|',
  '[',
  ']',
  '(',
  ')',
  '~',
  '-',
])

const createEmptyShape = (): ChatTextHeightShape => ({
  lineBuckets: [],
  blankLineCount: 1,
  lineCount: 0,
  characterCount: 0,
  maxCharacterUnits: 0,
})

const fromGeometryShape = (
  shape: ChatTextGeometryShape | null | undefined,
): ChatTextHeightShape | null => {
  if (!shape) return null
  let lineCount = 0
  for (let index = 1; index < shape.lineBuckets.length; index += 2) {
    lineCount += shape.lineBuckets[index] || 0
  }
  return {
    lineBuckets: shape.lineBuckets,
    blankLineCount: shape.blankLineCount,
    lineCount,
  }
}

export const createChatTextHeightShape = (
  text: string,
): ChatTextHeightShape => {
  const lineCountByCharacterUnits = new Map<number, number>()
  let blankLineCount = 0
  let characterCount = 0
  let currentLineCharacterUnits = 0
  let currentLineHasVisibleContent = false
  let maxCharacterUnits = 0

  const completeLine = () => {
    if (currentLineHasVisibleContent) {
      lineCountByCharacterUnits.set(
        currentLineCharacterUnits,
        (lineCountByCharacterUnits.get(currentLineCharacterUnits) || 0) + 1,
      )
      maxCharacterUnits = Math.max(maxCharacterUnits, currentLineCharacterUnits)
    } else {
      blankLineCount += 1
    }
    currentLineCharacterUnits = 0
    currentLineHasVisibleContent = false
  }

  for (const character of String(text || '')) {
    if (character === '\n') {
      completeLine()
      continue
    }
    characterCount += 1
    if (!currentLineHasVisibleContent && character.trim().length > 0) {
      currentLineHasVisibleContent = true
    }
    if (!COMMON_MARKDOWN_MARKERS.has(character)) {
      currentLineCharacterUnits +=
        (character.codePointAt(0) || 0) > 0xff ? 2 : 1
    }
  }
  completeLine()

  const lineBuckets: number[] = []
  Array.from(lineCountByCharacterUnits.entries())
    .sort(([left], [right]) => left - right)
    .forEach(([characterUnits, lineCount]) => {
      lineBuckets.push(characterUnits, lineCount)
    })

  return {
    lineBuckets,
    blankLineCount,
    lineCount: lineBuckets.reduce(
      (total, value, index) => (index % 2 === 1 ? total + value : total),
      0,
    ),
    characterCount,
    maxCharacterUnits,
  }
}

const getGeometryShape = (
  message: ChatMessage,
  field: 'contentShape' | 'outputShape' | 'diffShape' | 'detailsShape',
  fallback: () => ChatTextHeightShape,
): ChatTextHeightShape | null => {
  const geometry = message.geometry as ChatMessageGeometry | undefined
  return fromGeometryShape(geometry?.[field]) || fallback()
}

const getMessageText = (
  message: ChatMessage,
  field: 'content' | 'output' | 'diff' | 'details',
): string => {
  if (field === 'content') return String(message.content || '')
  return String(message.metadata?.[field] || '')
}

const estimateWrappedTextHeight = (
  shape: ChatTextHeightShape,
  viewportWidth: number | null | undefined,
  lineHeight = ESTIMATED_TEXT_LINE_HEIGHT,
  blankLineHeight = ESTIMATED_BLANK_LINE_HEIGHT,
  horizontalPadding = CHAT_ROW_HORIZONTAL_PADDING,
): number => {
  const normalizedWidth = normalizeViewportWidth(viewportWidth)
  const availableWidth = Math.max(1, normalizedWidth - horizontalPadding)
  const charactersPerLine = Math.max(
    8,
    Math.floor(availableWidth / ESTIMATED_MONOSPACE_CHARACTER_WIDTH),
  )
  let wrappedLineCount = 0
  for (let index = 0; index + 1 < shape.lineBuckets.length; index += 2) {
    const characterUnits = shape.lineBuckets[index] || 0
    const lineCount = shape.lineBuckets[index + 1] || 0
    wrappedLineCount +=
      lineCount * Math.max(1, Math.ceil(characterUnits / charactersPerLine))
  }

  return wrappedLineCount * lineHeight + shape.blankLineCount * blankLineHeight
}

const isEmptyShape = (shape: ChatTextHeightShape | null | undefined): boolean =>
  !shape || shape.lineBuckets.length === 0

/** A closed card's rows below its header: independent of the width, since each line is cut to one row. */
const closedCardBodyHeight = (
  hasInputLine: boolean,
  outputShape: ChatTextHeightShape | null,
): number => {
  const { shown, hidden } = resolveOutputPreviewRows(
    getChatTextShapeLineCount(outputShape),
  )
  const outputRows = shown + (hidden > 0 ? 1 : 0)
  return hasInputLine || outputRows > 0
    ? CLOSED_CARD_BODY_PADDING +
        (hasInputLine ? CLOSED_CARD_INPUT_LINE_HEIGHT : 0) +
        outputRows * CLOSED_CARD_OUTPUT_LINE_HEIGHT
    : 0
}

const estimateOpenCardBodyHeight = (
  estimate: ChatRowHeightEstimate,
  viewportWidth: number | null | undefined,
): number => {
  const textHeight = (
    shape: ChatTextHeightShape | null | undefined,
    lineHeight: number,
    maxHeight: number,
  ): number =>
    shape && !isEmptyShape(shape)
      ? Math.min(
          maxHeight,
          estimateWrappedTextHeight(
            shape,
            viewportWidth,
            lineHeight,
            lineHeight,
            OPEN_CARD_HORIZONTAL_PADDING,
          ),
        )
      : 0
  return (
    CLOSED_CARD_BODY_PADDING +
    textHeight(
      estimate.textShape,
      OPEN_CARD_INPUT_LINE_HEIGHT,
      OPEN_CARD_INPUT_MAX_HEIGHT,
    ) +
    OPEN_CARD_RESULT_LINE_HEIGHT +
    textHeight(
      estimate.outputShape,
      OPEN_CARD_OUTPUT_LINE_HEIGHT,
      OPEN_CARD_OUTPUT_MAX_HEIGHT,
    )
  )
}

const estimateBannerContentDelta = (
  estimate: ChatRowHeightEstimate,
  viewportWidth: number | null | undefined,
): number => {
  const kind = estimate.bannerKind
  if (kind === 'command' || kind === 'tool_call') {
    return estimate.isOpen
      ? estimateOpenCardBodyHeight(estimate, viewportWidth)
      : 0
  }
  if (kind === 'ask' && estimate.textShape) {
    return Math.min(
      APPROVAL_COMMAND_MAX_HEIGHT,
      estimateWrappedTextHeight(estimate.textShape, viewportWidth, 18, 18, 72),
    )
  }

  // Streaming reasoning: its fixed height is a lower bound for the visible output body, not an amount to add twice.
  if (kind === 'reasoning' && estimate.outputShape) {
    const outputHeight = estimateWrappedTextHeight(
      estimate.outputShape,
      viewportWidth,
      ESTIMATED_BANNER_OUTPUT_LINE_HEIGHT,
      5,
      40,
    )
    return Math.max(
      0,
      Math.min(
        STREAMING_REASONING_BANNER_HEIGHT,
        42 + outputHeight + REASONING_ROW_CHROME,
      ) - estimate.fixedHeight,
    )
  }

  return 0
}

export const createFixedChatRowHeightEstimate = (
  fixedHeight: number,
): ChatRowHeightEstimate => ({
  fixedHeight,
  textShape: null,
  bannerKind: null,
})

export const createChatRowHeightEstimate = (
  message: ChatMessage,
  kind: ChatEstimatedRowKind,
  isOpen = false,
): ChatRowHeightEstimate => {
  if (kind === 'boundary') {
    return createFixedChatRowHeightEstimate(COMPACTION_BOUNDARY_HEIGHT)
  }

  const contentShape = getGeometryShape(message, 'contentShape', () =>
    createChatTextHeightShape(getMessageText(message, 'content')),
  )

  if (kind === 'user') {
    const hasImages =
      (message.geometry?.inputImageCount || 0) > 0 ||
      (Array.isArray(message.metadata?.inputImages) &&
        message.metadata.inputImages.length > 0)
    return {
      fixedHeight:
        ESTIMATED_USER_TEXT_ROW_CHROME +
        (hasImages ? ESTIMATED_IMAGE_STRIP_HEIGHT : 0),
      textShape: contentShape,
      bannerKind: null,
    }
  }

  const outputShape = getGeometryShape(message, 'outputShape', () =>
    createChatTextHeightShape(
      extractCommandOutputDisplayText(getMessageText(message, 'output')),
    ),
  )
  const diffShape = getGeometryShape(message, 'diffShape', () =>
    createChatTextHeightShape(getMessageText(message, 'diff')),
  )
  const detailsShape = getGeometryShape(message, 'detailsShape', () =>
    createChatTextHeightShape(getMessageText(message, 'details')),
  )

  switch (message.type) {
    case 'command':
    case 'tool_call': {
      const hasInputLine =
        !isEmptyShape(contentShape) &&
        (message.type === 'tool_call' || !!message.metadata?.intent?.trim())
      return {
        fixedHeight:
          CLOSED_CARD_HEADER_HEIGHT +
          TOOL_ROW_SPACING +
          (isOpen ? 0 : closedCardBodyHeight(hasInputLine, outputShape)),
        textShape: contentShape,
        outputShape,
        bannerKind: message.type,
        isOpen,
      }
    }
    case 'file_edit':
      return {
        fixedHeight:
          CLOSED_CARD_HEADER_HEIGHT +
          TOOL_ROW_SPACING +
          (message.metadata?.action === 'error'
            ? closedCardBodyHeight(false, outputShape)
            : 0),
        textShape: null,
        diffShape,
        bannerKind: 'file_edit',
      }
    case 'sub_tool':
      return {
        fixedHeight: COLLAPSED_SUB_TOOL_ROW_HEIGHT,
        textShape: null,
        outputShape,
        bannerKind: 'sub_tool',
      }
    case 'reasoning':
      return {
        fixedHeight: message.streaming
          ? STREAMING_REASONING_BANNER_HEIGHT
          : COLLAPSED_SUB_TOOL_ROW_HEIGHT,
        textShape: null,
        outputShape,
        bannerKind: 'reasoning',
      }
    case 'compaction':
      return {
        fixedHeight: COMPACTION_BANNER_HEIGHT,
        textShape: null,
        bannerKind: 'compaction',
      }
    case 'ask':
      return message.metadata?.decision
        ? createFixedChatRowHeightEstimate(
            CLOSED_CARD_HEADER_HEIGHT + TOOL_ROW_SPACING,
          )
        : {
            fixedHeight: APPROVAL_CARD_CHROME,
            textShape: contentShape,
            bannerKind: 'ask',
          }
    case 'alert':
    case 'error':
      return {
        fixedHeight: ALERT_BANNER_HEIGHT,
        textShape: contentShape,
        detailsShape,
        bannerKind: message.type,
      }
    default:
      return {
        fixedHeight:
          ESTIMATED_ASSISTANT_TEXT_ROW_CHROME +
          estimateMarkdownImagesHeight(getMessageText(message, 'content')),
        textShape: contentShape,
        bannerKind: null,
      }
  }
}

export const resolveChatRowHeightEstimate = (
  estimate: ChatRowHeightEstimate,
  options: ResolveChatRowHeightEstimateOptions = {},
): number => {
  const contentHeight = estimate.bannerKind
    ? estimateBannerContentDelta(estimate, options.viewportWidth)
    : estimate.textShape
      ? estimateWrappedTextHeight(estimate.textShape, options.viewportWidth)
      : 0
  const roleLabelHeight = options.showAssistantRoleLabel
    ? ESTIMATED_ASSISTANT_ROLE_LABEL_HEIGHT
    : 0
  const actionsHeight = options.showAssistantGroupActions
    ? ESTIMATED_ASSISTANT_ACTIONS_HEIGHT
    : 0

  return Math.max(
    MIN_CHAT_ROW_HEIGHT,
    Math.ceil(
      estimate.fixedHeight + contentHeight + roleLabelHeight + actionsHeight,
    ),
  )
}

export const getChatTextShapeLineCount = (
  shape: ChatTextHeightShape | null | undefined,
): number =>
  shape?.lineCount ??
  shape?.lineBuckets.reduce(
    (total, value, index) => (index % 2 === 1 ? total + value : total),
    0,
  ) ??
  0

export const createEmptyChatTextHeightShape = (): ChatTextHeightShape =>
  createEmptyShape()
