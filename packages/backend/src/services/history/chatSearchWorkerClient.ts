import type { Worker, WorkerOptions } from 'node:worker_threads'
import type { ChatSearchResult } from '@gyshell/shared'

export type ChatSearchWorkerFactory = (options: WorkerOptions) => Worker
export interface ChatSearchRequest { id: number; sessionId: string; query: string; limit?: number }
export type ChatSearchReply = { id: number; result: ChatSearchResult } | { id: number; error: string }

/** One reader/thread per store, only while Find is in use. Closing the database
 * or a worker crash settles every outstanding request and drops its text cache. */
export class ChatSearchWorkerClient {
  private worker?: Worker
  private idle?: ReturnType<typeof setTimeout>
  private nextId = 0
  private readonly pending = new Map<number, { resolve: (value: ChatSearchResult) => void; reject: (error: Error) => void }>()

  constructor(private readonly filePath: string, private readonly createWorker: ChatSearchWorkerFactory) {}

  private start(): Worker {
    const worker = this.createWorker({ workerData: { filePath: this.filePath } })
    this.worker = worker
    worker.on('message', (reply: ChatSearchReply) => {
      if (worker !== this.worker) return
      const request = this.pending.get(reply.id)
      if (!request) return
      this.pending.delete(reply.id)
      if ('error' in reply) request.reject(new Error(reply.error))
      else request.resolve(reply.result)
      if (this.pending.size === 0) this.idle = setTimeout(() => this.close(), 30_000).unref()
    })
    worker.on('error', (error: Error) => { if (this.worker === worker) this.close(error) })
    worker.on('exit', (code) => {
      if (this.worker === worker) this.close(new Error(`Chat search worker exited (${code})`))
    })
    return worker
  }

  search(sessionId: string, query: string, limit?: number): Promise<ChatSearchResult> {
    clearTimeout(this.idle)
    return new Promise((resolve, reject) => {
      const worker = this.worker ?? this.start()
      const request: ChatSearchRequest = { id: ++this.nextId, sessionId, query, limit }
      this.pending.set(request.id, { resolve, reject })
      try { worker.postMessage(request) } catch (error) { this.close(error as Error) }
    })
  }

  close(error = new Error('Chat search closed')): void {
    clearTimeout(this.idle)
    const worker = this.worker
    this.worker = undefined
    if (worker) void worker.terminate()
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
  }
}
