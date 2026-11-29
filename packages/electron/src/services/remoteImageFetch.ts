import type { RemoteImageErrorCode } from '@gyshell/shared'

/** `code` says why it failed for the UI to word it; `error` is the English detail. */
export type RemoteImageFetchResult =
  | { ok: true; contentBase64: string; mimeType: string }
  | { ok: false; error: string; code: RemoteImageErrorCode }

export const REMOTE_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const REMOTE_IMAGE_TIMEOUT_MS = 15_000

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** The body, or null once it passes `maxBytes` (the rest is not downloaded). */
const readBodyWithLimit = async (response: Response, maxBytes: number): Promise<Buffer | null> => {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/**
 * Downloads an http(s) image that a chat reply embeds, for the renderer to show
 * as a blob. Runs in the main process (no cookies, no Referer) and keeps the
 * renderer CSP free of remote image origins. The desktop passes Electron's
 * `net.fetch`, which uses the system proxy.
 */
export async function fetchRemoteImage(
  url: unknown,
  fetchImpl: FetchLike = fetch,
): Promise<RemoteImageFetchResult> {
  let parsed: URL
  try {
    parsed = new URL(String(url))
  } catch {
    return { ok: false, code: 'invalidUrl', error: 'Invalid image URL.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'invalidUrl', error: 'Only http and https images can be loaded.' }
  }

  try {
    const response = await fetchImpl(parsed.toString(), {
      redirect: 'follow',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS),
    })
    if (!response.ok) {
      return { ok: false, code: 'httpStatus', error: `The image server answered ${response.status}.` }
    }
    const mimeType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!mimeType.startsWith('image/')) {
      return { ok: false, code: 'notImage', error: 'The link does not point to an image.' }
    }
    const declaredLength = Number(response.headers.get('content-length') || 0)
    if (declaredLength > REMOTE_IMAGE_MAX_BYTES) {
      return { ok: false, code: 'tooLarge', error: 'The image is larger than 10 MB.' }
    }
    const bytes = await readBodyWithLimit(response, REMOTE_IMAGE_MAX_BYTES)
    if (!bytes) {
      return { ok: false, code: 'tooLarge', error: 'The image is larger than 10 MB.' }
    }
    return { ok: true, contentBase64: bytes.toString('base64'), mimeType }
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : String(error)
    return { ok: false, code: 'network', error: `Failed to load the image: ${message}` }
  }
}
