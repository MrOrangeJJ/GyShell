import { sha256Hex } from './canonical'

/**
 * Stable application tool identities vs. per-target wire identities. Tool calls in history stay valid when
 * the model, API or provider changes.
 *
 * The application keeps its own `toolCallId` (AIMessage.tool_calls[].id === ToolMessage.tool_call_id) and tool
 * names (built-ins, MCP names that may contain dots or exceed provider limits). Each request projects them to wire
 * identifiers that every supported API accepts: `^[a-zA-Z0-9_-]{1,64}$` (Anthropic allows 128, OpenAI 64 → 64).
 *
 * Mapping rules:
 * - an identifier that is already wire-safe maps to itself (keeps today's wire bytes for valid names/ids)
 * - an unsafe identifier maps to `<sanitized prefix>_<8 hex of sha256(original)>` (deterministic, order independent)
 * - collisions are detected; a colliding candidate is re-salted, and an unresolvable collision throws
 * - the map is reversible (wire → app); its snapshot travels with the prepared request (fingerprint, decoding)
 *
 * The map is not stored with the history: the application identities are, and every request derives the same wire
 * identities from them again.
 */

export const WIRE_IDENTIFIER_MAX = 64
const WIRE_SAFE_RE = /^[a-zA-Z0-9_-]{1,64}$/
const HASH_LENGTH = 8
const MAX_SALT_ATTEMPTS = 8

export interface ToolMapScope {
  readonly targetFingerprint: string
  readonly attemptId?: string
}

export interface ToolIdentityMapSnapshot {
  readonly v: 1
  readonly scope: ToolMapScope
  /** [appName, wireName] */
  readonly names: ReadonlyArray<readonly [string, string]>
  /** [appCallId, wireCallId] */
  readonly ids: ReadonlyArray<readonly [string, string]>
}

export class ToolIdentityCollisionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolIdentityCollisionError'
  }
}

export function isWireSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && WIRE_SAFE_RE.test(value)
}

function hashedWireIdentifier(original: string, fallbackPrefix: string, salt: number): string {
  const sanitized = original.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  const base = (sanitized || fallbackPrefix).slice(0, WIRE_IDENTIFIER_MAX - HASH_LENGTH - 1)
  const hash = sha256Hex(`gyshell-tool-identity:v1:${salt}:${original}`).slice(0, HASH_LENGTH)
  return `${base}_${hash}`
}

class BijectiveMap {
  private readonly forward = new Map<string, string>()
  private readonly reverse = new Map<string, string>()

  constructor(
    private readonly kind: 'name' | 'id',
    private readonly fallbackPrefix: string
  ) {}

  wireFor(appValue: string): string {
    if (typeof appValue !== 'string' || appValue.length === 0) {
      throw new ToolIdentityCollisionError(`Tool ${this.kind} must be a non-empty string`)
    }
    const existing = this.forward.get(appValue)
    if (existing !== undefined) return existing
    // candidates in order: the value itself when it is wire-safe, then salted hashes, each computed only when needed
    if (isWireSafeIdentifier(appValue) && !this.reverse.has(appValue)) {
      this.set(appValue, appValue)
      return appValue
    }
    for (let salt = 0; salt < MAX_SALT_ATTEMPTS; salt += 1) {
      const candidate = hashedWireIdentifier(appValue, this.fallbackPrefix, salt)
      if (!this.reverse.has(candidate)) {
        this.set(appValue, candidate)
        return candidate
      }
    }
    throw new ToolIdentityCollisionError(`Unresolvable wire ${this.kind} collision for ${JSON.stringify(appValue)}`)
  }

  set(appValue: string, wireValue: string): void {
    if (!isWireSafeIdentifier(wireValue)) {
      throw new ToolIdentityCollisionError(`Wire ${this.kind} ${JSON.stringify(wireValue)} is not wire-safe`)
    }
    const currentWire = this.forward.get(appValue)
    const currentOwner = this.reverse.get(wireValue)
    if ((currentWire !== undefined && currentWire !== wireValue) || (currentOwner !== undefined && currentOwner !== appValue)) {
      throw new ToolIdentityCollisionError(
        `Wire ${this.kind} mapping conflict: ${JSON.stringify(appValue)} -> ${JSON.stringify(wireValue)}`
      )
    }
    this.forward.set(appValue, wireValue)
    this.reverse.set(wireValue, appValue)
  }

  appFor(wireValue: string): string | undefined {
    return this.reverse.get(wireValue)
  }

  entries(): Array<[string, string]> {
    return Array.from(this.forward.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  }
}

export class ToolIdentityMap {
  private readonly names = new BijectiveMap('name', 'tool')
  private readonly ids = new BijectiveMap('id', 'call')

  constructor(readonly scope: ToolMapScope) {}

  /**
   * Register a full set of tool names. Wire-safe names are registered first so that a hashed fallback can never
   * take an identifier that a valid name maps to itself.
   */
  registerToolNames(appNames: Iterable<string>): void {
    const unique = Array.from(new Set(appNames)).sort()
    for (const name of unique) if (isWireSafeIdentifier(name)) this.names.wireFor(name)
    for (const name of unique) if (!isWireSafeIdentifier(name)) this.names.wireFor(name)
  }

  registerCallIds(appIds: Iterable<string>): void {
    const unique = Array.from(new Set(appIds)).sort()
    for (const id of unique) if (isWireSafeIdentifier(id)) this.ids.wireFor(id)
    for (const id of unique) if (!isWireSafeIdentifier(id)) this.ids.wireFor(id)
  }

  wireToolName(appName: string): string {
    return this.names.wireFor(appName)
  }

  wireCallId(appId: string): string {
    return this.ids.wireFor(appId)
  }

  /** Reverse lookup for a tool name returned by the provider; unknown names are returned unchanged. */
  appToolName(wireName: string): string {
    return this.names.appFor(wireName) ?? wireName
  }

  /** Reverse lookup for a call id returned by the provider; new provider ids are returned unchanged. */
  appCallId(wireId: string): string {
    return this.ids.appFor(wireId) ?? wireId
  }

  hasRewrites(): boolean {
    return (
      this.names.entries().some(([app, wire]) => app !== wire) || this.ids.entries().some(([app, wire]) => app !== wire)
    )
  }

  snapshot(): ToolIdentityMapSnapshot {
    return { v: 1, scope: { ...this.scope }, names: this.names.entries(), ids: this.ids.entries() }
  }

  static fromSnapshot(snapshot: ToolIdentityMapSnapshot): ToolIdentityMap {
    if (!snapshot || snapshot.v !== 1 || !snapshot.scope || typeof snapshot.scope.targetFingerprint !== 'string') {
      throw new ToolIdentityCollisionError('Invalid tool identity map snapshot')
    }
    const map = new ToolIdentityMap(snapshot.scope)
    for (const [app, wire] of snapshot.names) map.names.set(app, wire)
    for (const [app, wire] of snapshot.ids) map.ids.set(app, wire)
    return map
  }
}
