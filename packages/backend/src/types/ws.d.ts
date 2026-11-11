declare module 'ws' {
  export class WebSocketServer {
    constructor(options: { host?: string; port?: number; server?: import('node:http').Server })
    readonly clients: Set<{ terminate(): void }>
    on(event: 'connection', listener: (socket: any, request?: any) => void): void
    on(event: 'error', listener: (error: unknown) => void): void
    on(event: 'connection' | 'error', listener: (...args: any[]) => void): void
    close(callback?: (error?: Error) => void): void
  }

  /** The client, as the specs use it. */
  export class WebSocket {
    constructor(url: string, options?: { headers?: Record<string, string> })
    on(event: 'message', listener: (data: unknown) => void): this
    on(event: string, listener: (...args: any[]) => void): this
    once(event: string, listener: (...args: any[]) => void): this
    send(data: string): void
    close(code?: number, reason?: string): void
    terminate(): void
  }
}
