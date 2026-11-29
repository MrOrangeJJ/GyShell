export interface ChatMediaEntry {
  /** blob: URL owned by this store; revoked when the entry is evicted. */
  url: string
  mimeType: string
  bytes: number
}

export interface ChatMediaPayload {
  contentBase64: string
  mimeType: string
}

const DEFAULT_MAX_CACHED_BYTES = 64 * 1024 * 1024

const decodeBase64 = (contentBase64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/**
 * Images shown in chat replies, as blob URLs, keyed by where they came from
 * (terminal + path + size, or web URL). Past a byte budget, least recently
 * used entries no image on screen retains are evicted; concurrent loads of one
 * key share one request.
 */
export class ChatMediaStore {
  private readonly entries = new Map<string, ChatMediaEntry>()
  private readonly inflight = new Map<string, Promise<ChatMediaEntry>>()
  private readonly retainCounts = new Map<string, number>()
  private totalBytes = 0

  constructor(
    private readonly maxBytes = DEFAULT_MAX_CACHED_BYTES,
    private readonly createObjectUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
    private readonly revokeObjectUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
  ) {}

  /** A file regenerated in place (same path, same size) gets a new key through its modification time. */
  static fileKey(
    terminalId: string,
    path: string,
    size: number | undefined,
    modifiedAt?: number,
  ): string {
    return `file\u0000${terminalId}\u0000${path}\u0000${size ?? ''}\u0000${modifiedAt ?? ''}`
  }

  static webKey(url: string): string {
    return `web\u0000${url}`
  }

  get(key: string): ChatMediaEntry | undefined {
    const entry = this.entries.get(key)
    if (entry) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    return entry
  }

  load(key: string, fetchPayload: () => Promise<ChatMediaPayload>): Promise<ChatMediaEntry> {
    const cached = this.get(key)
    if (cached) return Promise.resolve(cached)
    const pending = this.inflight.get(key)
    if (pending) return pending

    const request = fetchPayload()
      .then((payload) => {
        const bytes = decodeBase64(payload.contentBase64)
        const entry: ChatMediaEntry = {
          url: this.createObjectUrl(new Blob([bytes], { type: payload.mimeType })),
          mimeType: payload.mimeType,
          bytes: bytes.length,
        }
        this.entries.set(key, entry)
        this.totalBytes += entry.bytes
        this.evict(key)
        return entry
      })
      .finally(() => {
        this.inflight.delete(key)
      })
    this.inflight.set(key, request)
    return request
  }

  /**
   * Loads an entry for an image to show and retains it from the start, so no
   * other load finishing in the meantime can evict it before the image has it.
   * The caller calls `release` once the image goes (or it no longer wants it).
   */
  async acquire(
    key: string,
    fetchPayload: () => Promise<ChatMediaPayload>,
  ): Promise<{ entry: ChatMediaEntry; release: () => void }> {
    const release = this.retain(key)
    try {
      return { entry: await this.load(key, fetchPayload), release }
    } catch (error) {
      release()
      throw error
    }
  }

  /**
   * Keeps an entry's URL valid while an image shows it; returns the release.
   * Released entries become evictable again.
   */
  retain(key: string): () => void {
    this.retainCounts.set(key, (this.retainCounts.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.retainCounts.get(key) ?? 1) - 1
      if (remaining > 0) {
        this.retainCounts.set(key, remaining)
      } else {
        this.retainCounts.delete(key)
      }
      this.evict(null)
    }
  }

  /** Drops one entry (a broken or outdated image) so the next load reads it again. */
  invalidate(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.totalBytes -= entry.bytes
    this.revokeObjectUrl(entry.url)
  }

  /** Keeps `keepKey` (the entry just loaded) even when it alone exceeds the budget. */
  private evict(keepKey: string | null): void {
    for (const [key, entry] of this.entries) {
      if (this.totalBytes <= this.maxBytes) break
      if (key === keepKey || this.retainCounts.has(key)) continue
      this.entries.delete(key)
      this.totalBytes -= entry.bytes
      this.revokeObjectUrl(entry.url)
    }
  }
}
