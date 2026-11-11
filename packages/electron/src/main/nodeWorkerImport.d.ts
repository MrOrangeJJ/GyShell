// electron-vite: importing "<module>?nodeWorker" builds that module as a worker chunk and returns a function that
// starts it (same declaration as electron-vite/node.d.ts, kept local so the rest of that file's globals stay out).
declare module "*?nodeWorker" {
  import type { Worker, WorkerOptions } from "node:worker_threads";
  export default function createWorker(options: WorkerOptions): Worker;
}
