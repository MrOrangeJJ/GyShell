import assert from 'node:assert/strict'
import { ChatMediaStore } from './ChatMediaStore'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const payload = (bytes: number) => ({
  contentBase64: Buffer.alloc(bytes, 1).toString('base64'),
  mimeType: 'image/png',
})

const createStore = (maxBytes: number) => {
  let next = 0
  const revoked: string[] = []
  const store = new ChatMediaStore(
    maxBytes,
    () => `blob:test/${++next}`,
    (url) => revoked.push(url),
  )
  return { store, revoked }
}

const main = async (): Promise<void> => {
  await runCase('concurrent loads of one key share one request and cache the result', async () => {
    const { store } = createStore(1024)
    let calls = 0
    const fetchPayload = async () => {
      calls += 1
      return payload(10)
    }
    const [first, second] = await Promise.all([
      store.load('a', fetchPayload),
      store.load('a', fetchPayload),
    ])
    assert.equal(calls, 1)
    assert.equal(first, second)
    assert.equal(first.bytes, 10)
    assert.equal(first.mimeType, 'image/png')
    assert.equal(await store.load('a', fetchPayload), first)
    assert.equal(calls, 1)
  })

  await runCase('least recently used entries are evicted past the byte budget', async () => {
    const { store, revoked } = createStore(25)
    const a = await store.load('a', async () => payload(10))
    await store.load('b', async () => payload(10))
    store.get('a') // a is now newer than b
    await store.load('c', async () => payload(10))
    assert.equal(store.get('b'), undefined, 'b was the least recently used')
    assert.equal(store.get('a'), a)
    assert.deepEqual(revoked, ['blob:test/2'])
  })

  await runCase('an entry larger than the budget is kept until the next load', async () => {
    const { store } = createStore(5)
    const big = await store.load('big', async () => payload(50))
    assert.equal(store.get('big'), big)
    await store.load('small', async () => payload(1))
    assert.equal(store.get('big'), undefined)
  })

  await runCase('a failed load is not cached', async () => {
    const { store } = createStore(1024)
    await assert.rejects(store.load('a', async () => Promise.reject(new Error('offline'))), /offline/)
    const entry = await store.load('a', async () => payload(3))
    assert.equal(entry.bytes, 3)
  })

  await runCase('invalidate drops and revokes an entry', async () => {
    const { store, revoked } = createStore(1024)
    const entry = await store.load('a', async () => payload(3))
    store.invalidate('a')
    assert.equal(store.get('a'), undefined)
    assert.deepEqual(revoked, [entry.url])
  })

  await runCase('retained entries are not evicted until released', async () => {
    const { store, revoked } = createStore(15)
    const a = await store.load('a', async () => payload(10))
    const release = store.retain('a')
    await store.load('b', async () => payload(10))
    // (no get() here: it would make a the most recently used entry)
    assert.deepEqual(revoked, [], 'nothing on screen was revoked')
    release()
    release() // a second call is a no-op
    assert.equal(store.get('a'), undefined, 'released and over budget: a goes (b is newer)')
    assert.deepEqual(revoked, [a.url])
  })

  await runCase('an acquired entry survives other loads finishing before its caller resumes', async () => {
    const { store, revoked } = createStore(15)
    let finishA: (value: ReturnType<typeof payload>) => void = () => undefined
    const a = store.acquire('a', () => new Promise((resolve) => { finishA = resolve }))
    const b = store.acquire('b', async () => payload(10))
    finishA(payload(10))
    const [acquiredA, acquiredB] = await Promise.all([a, b])
    assert.deepEqual(revoked, [], 'both are on screen: neither URL was revoked')
    assert.notEqual(acquiredA.entry.url, acquiredB.entry.url)
    acquiredA.release()
    assert.deepEqual(revoked, [acquiredA.entry.url], 'released and over budget: a goes')

    acquiredB.release()
  })

  await runCase('a failed acquire leaves no retain behind', async () => {
    const { store, revoked } = createStore(15)
    await assert.rejects(store.acquire('c', async () => { throw new Error('offline') }), /offline/)
    // c loads later; a retain left from the failure would keep it past the budget
    const c = await store.load('c', async () => payload(10))
    await store.load('d', async () => payload(10))
    assert.deepEqual(revoked, [c.url], 'c is evicted like any entry nothing shows')
  })

  await runCase('file and web keys never collide', () => {
    assert.notEqual(ChatMediaStore.fileKey('t', '/a', 1), ChatMediaStore.fileKey('t', '/a', 2))
    assert.notEqual(ChatMediaStore.fileKey('t', 'https://x', undefined), ChatMediaStore.webKey('https://x'))
    assert.notEqual(
      ChatMediaStore.fileKey('t', '/chart.png', 70, 1_000),
      ChatMediaStore.fileKey('t', '/chart.png', 70, 2_000),
      'a chart regenerated at the same size is a new image',
    )
  })
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
