import type { ErrorClassification } from './contracts'

/**
 * Classification of errors that left a model call. Call sites rethrow a gate failure's
 * original error, so UI messages and error details stay exactly what the provider or transport raised; the gate's
 * classification travels with that error object here, and retry loops read it instead of re-deriving it.
 *
 * This module has no runtime imports, so AgentHelper's retry loop (AgentHelper/utils/runtime) reads it without
 * loading the rest of the model layer.
 */

const classifications = new WeakMap<object, ErrorClassification>()

const isObjectLike = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

/** Remembers the classification of `error`; primitives cannot carry one and are ignored. */
export function rememberErrorClassification(error: unknown, classification: ErrorClassification): void {
  if (isObjectLike(error)) classifications.set(error, classification)
}

/** The classification a model call gave `error`, if the error left one. */
export function rememberedErrorClassification(error: unknown): ErrorClassification | undefined {
  return isObjectLike(error) ? classifications.get(error) : undefined
}
