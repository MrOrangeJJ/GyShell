import { parentPort, workerData } from 'node:worker_threads'
import { openBetterSqlite3Database } from './betterSqlite3Runtime'
import { createSqliteChatSearch } from './chatSearchSqlite'
import type { ChatSearchRequest, ChatSearchReply } from './chatSearchWorkerClient'

const db = openBetterSqlite3Database(workerData.filePath, { readonly: true, fileMustExist: true })
const search = createSqliteChatSearch(db)
const port = parentPort!
port.on('message', ({ id, sessionId, query, limit }: ChatSearchRequest) => {
  let reply: ChatSearchReply
  try { reply = { id, result: search(sessionId, query, limit) } }
  catch (error) { reply = { id, error: error instanceof Error ? error.message : String(error) } }
  port.postMessage(reply)
})
