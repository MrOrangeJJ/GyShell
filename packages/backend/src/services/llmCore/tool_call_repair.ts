/** Tool-call id and name repair, shared by the agent and the model layer (prepareForTarget) so both repair a call
 * the same way. */

export interface ModelToolCall {
  id?: string
  name?: string
  args?: unknown
  [key: string]: unknown
}

export interface ToolCallIdRepair {
  ordinal: number
  previousId: string | null
  repairedId: string
  reason: 'empty' | 'duplicate'
}

export interface NormalizeToolCallIdsResult {
  toolCalls: ModelToolCall[]
  repairs: ToolCallIdRepair[]
}

export interface NormalizeToolCallNamesResult {
  toolCalls: ModelToolCall[]
  repairedOrdinals: number[]
}

export const INVALID_TOOL_CALL_NAME = 'gyshell_invalid_tool_call'

export function preserveOpaqueNonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/**
 * Repair only protocol-invalid ids. Existing non-empty, unique ids are never
 * changed or removed.
 */
export function normalizeToolCallIds(
  toolCalls: ModelToolCall[],
  createId: () => string
): NormalizeToolCallIdsResult {
  const reservedIds = new Set(
    toolCalls
      .map((call) => preserveOpaqueNonBlankString(call.id))
      .filter((id): id is string => id !== null)
  )
  const seenIds = new Set<string>()
  const repairs: ToolCallIdRepair[] = []
  const normalized = toolCalls.map((toolCall, ordinal) => {
    // Tool-call ids are opaque protocol values. Preserve every non-empty id
    // byte-for-byte; trimming here can both corrupt an id and invent a duplicate.
    const existingId = preserveOpaqueNonBlankString(toolCall.id)
    if (existingId && !seenIds.has(existingId)) {
      seenIds.add(existingId)
      return { ...toolCall, id: existingId }
    }

    let repairedId = ''
    do {
      repairedId = `gyshell_repaired_${createId()}`
    } while (reservedIds.has(repairedId) || seenIds.has(repairedId))
    reservedIds.add(repairedId)
    seenIds.add(repairedId)
    repairs.push({
      ordinal,
      previousId: existingId,
      repairedId,
      reason: existingId ? 'duplicate' : 'empty'
    })
    return { ...toolCall, id: repairedId }
  })

  return { toolCalls: normalized, repairs }
}

/** Repair only missing/blank function names so the stored assistant message is
 * serializable while retaining the original call id and ordinal. */
export function normalizeToolCallNames(
  toolCalls: ModelToolCall[]
): NormalizeToolCallNamesResult {
  const repairedOrdinals: number[] = []
  const normalized = toolCalls.map((toolCall, ordinal) => {
    if (typeof toolCall.name === 'string' && toolCall.name.trim().length > 0) {
      return toolCall
    }
    repairedOrdinals.push(ordinal)
    return { ...toolCall, name: INVALID_TOOL_CALL_NAME }
  })
  return { toolCalls: normalized, repairedOrdinals }
}
