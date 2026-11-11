/** Value checks shared by the model layer's decoders, projections and validators. */

export const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

export const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** A provider code, error type or stop reason is kept on an error or a span only when it is a short plain token. */
export const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/
