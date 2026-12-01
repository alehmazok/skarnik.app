import { describe, it, expect, vi, beforeEach } from 'vitest'
import { gunzipSync } from 'node:zlib'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

type Row = { direction: string; external_id: number; text: string; stress: string | null; translation: string; redirect_to: string | null }

// An in-memory `main_word` behind a PostgREST-shaped builder (eq, gte, lt, order desc, limit).
const table: Row[] = []
let requests = 0
function query() {
  const filters: Array<(r: Row) => boolean> = []
  let desc = false
  let limit = Infinity
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (col: keyof Row, v: unknown) => (filters.push(r => r[col] === v), builder),
    gte: (col: keyof Row, v: number) => (filters.push(r => (r[col] as number) >= v), builder),
    lt: (col: keyof Row, v: number) => (filters.push(r => (r[col] as number) < v), builder),
    order: (_: string, o: { ascending: boolean }) => ((desc = !o.ascending), builder),
    limit: (n: number) => ((limit = n), builder),
    then: (resolve: (v: unknown) => unknown) => {
      requests++
      const rows = table.filter(r => filters.every(f => f(r))).sort((a, b) => (desc ? b.external_id - a.external_id : a.external_id - b.external_id))
      return Promise.resolve({ data: rows.slice(0, limit), error: null }).then(resolve)
    },
  }
  return builder
}
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({ from: () => query() }) }))

import { MAX_AGE_MS, buildShard, dictionariesReady, getDictionaryManifest, getShard, rebuildShards, resetOfflineDictionaries } from '../server-dictionaries'
import { decodeShard } from '../dictionary-format'
import { contentHash } from '../index-format'

const row = (direction: string, external_id: number, text: string, translation = `<font color="#008000">${text}</font><script>x()</script>`, redirect_to: string | null = null): Row =>
  ({ direction, external_id, text, stress: null, translation, redirect_to })

beforeEach(() => {
  process.env.OFFLINE_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'offline-'))
  resetOfflineDictionaries()
  requests = 0
  table.length = 0
  table.push(
    row('belrus', 1, 'дом'),
    row('belrus', 999, 'дуб'),
    row('belrus', 1000, 'дуда'),
    row('belrus', 20_126, 'дву...', 'Глядзі <a href="/tsbm/20127">сюды</a>', '/belrus/20127'),
    row('belrus', 20_127, 'двух'),
    row('rusbel', 5, 'дом'),
    row('tsbm', 7, 'дом'),
  )
})

describe('buildShard', () => {
  it('reads one id span in 1,000-id requests and keeps sanitized html and alias targets', async () => {
    const shard = await buildShard('belrus', 0)
    expect(requests).toBe(10)
    const words = decodeShard(gunzipSync(shard.web.gzip).toString('utf8'))
    expect(words.map(w => w.id)).toEqual([1, 999, 1000])
    expect(words[0].html).toBe('<font color="#008000">дом</font>')
    expect(shard.web.info).toMatchObject({ n: 0, words: 3, path: '/offline-data/belrus/0.ndjson', bytes: shard.web.gzip.length })
    expect(shard.web.info.hash).toBe(contentHash(gunzipSync(shard.web.gzip).toString('utf8')))

    const alias = decodeShard(gunzipSync((await buildShard('belrus', 2)).web.gzip).toString('utf8'))[0]
    expect(alias).toMatchObject({ id: 20_126, redirectTo: { dict: 'belrus', id: 20_127 } })
    expect(alias.html).toBe('Глядзі <a href="/r/tsbm/20127">сюды</a>')
  })
})

describe('app shards', () => {
  it('keep the raw translation and redirect_to of the same rows', async () => {
    const shard = await buildShard('belrus', 2)
    expect(requests).toBe(10)
    const lines = gunzipSync(shard.app.gzip).toString('utf8').trimEnd().split('\n').map(l => JSON.parse(l))
    expect(lines).toEqual([
      { id: 20_126, stress: null, translation: 'Глядзі <a href="/tsbm/20127">сюды</a>', redirect_to: '/belrus/20127' },
      { id: 20_127, stress: null, translation: '<font color="#008000">двух</font><script>x()</script>', redirect_to: null },
    ])
    expect(shard.app.info).toMatchObject({ n: 2, words: 2, path: '/offline-data/apps/belrus/2.ndjson', bytes: shard.app.gzip.length })
  })

  it('have their own manifest and files', async () => {
    const manifest = await getDictionaryManifest('app')
    const belrus = manifest.dicts.find(d => d.dict === 'belrus')!
    expect(belrus.shards.map(s => s.path)).toEqual(['/offline-data/apps/belrus/0.ndjson', '/offline-data/apps/belrus/2.ndjson'])
    const file = (await getShard('belrus', 0, 'app'))!
    expect(file.info).toEqual(belrus.shards[0])
    expect(contentHash(gunzipSync(file.gzip).toString('utf8'))).toBe(file.info.hash)
  })
})

describe('disk cache', () => {
  it('lets a new process serve the shards without reading Supabase', async () => {
    const before = await getDictionaryManifest('app')
    const web = await getShard('belrus', 2)
    resetOfflineDictionaries()
    requests = 0
    expect(dictionariesReady()).toBe(false)
    expect(await getDictionaryManifest('app')).toEqual(before)
    expect((await getShard('belrus', 2))!.gzip.equals(web!.gzip)).toBe(true)
    expect(requests).toBe(0)
  })

  it('rebuilds after the max age, counted from the first build', async () => {
    await getDictionaryManifest()
    resetOfflineDictionaries()
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + MAX_AGE_MS + 1)
    requests = 0
    await getDictionaryManifest()
    expect(requests).toBeGreaterThan(0)
    vi.restoreAllMocks()
  })

  it('keeps a revalidated shard for the next process and removes the old files', async () => {
    await getDictionaryManifest()
    table.find(r => r.external_id === 20_127)!.translation = 'новы пераклад'
    await rebuildShards('belrus', [20_127])
    const rebuilt = (await getDictionaryManifest('app')).dicts[0].shards[1]
    resetOfflineDictionaries()
    requests = 0
    expect((await getDictionaryManifest('app')).dicts[0].shards[1]).toEqual(rebuilt)
    expect(requests).toBe(0)
    const dir = path.join(process.env.OFFLINE_DATA_DIR!, 'dictionaries', 'belrus')
    expect(readdirSync(dir).filter(f => f.startsWith('app-2-'))).toEqual([`app-2-${rebuilt.hash}.ndjson.gz`])
  })
})

describe('manifest and rebuilds', () => {
  it('lists the non-empty shards of every dictionary', async () => {
    const manifest = await getDictionaryManifest()
    const belrus = manifest.dicts.find(d => d.dict === 'belrus')!
    expect(belrus.shards.map(s => s.n)).toEqual([0, 2])
    expect(belrus.words).toBe(5)
    expect(belrus.bytes).toBe(belrus.shards[0].bytes + belrus.shards[1].bytes)
    expect(manifest.dicts.map(d => d.words)).toEqual([5, 1, 1])
    expect(await getShard('belrus', 1)).toBeNull()
  })

  it('rebuilds only the shards of the changed ids', async () => {
    const before = await getDictionaryManifest()
    table.find(r => r.external_id === 20_127)!.translation = 'новы пераклад'
    table.push(row('belrus', 31_000, 'новае'))
    requests = 0
    expect(await rebuildShards('belrus', [20_127, 31_000])).toEqual([2, 3])
    expect(requests).toBe(20)
    const after = (await getDictionaryManifest()).dicts.find(d => d.dict === 'belrus')!
    const old = before.dicts.find(d => d.dict === 'belrus')!
    expect(after.shards[0].hash).toBe(old.shards[0].hash)
    expect(after.shards[1].hash).not.toBe(old.shards[1].hash)
    expect(after.shards.map(s => s.n)).toEqual([0, 2, 3])
  })

  it('drops a shard whose words were all deleted', async () => {
    await getDictionaryManifest()
    table.splice(0, table.length, ...table.filter(r => !(r.direction === 'belrus' && r.external_id > 20_000)))
    await rebuildShards('belrus', [20_126])
    expect((await getDictionaryManifest()).dicts[0].shards.map(s => s.n)).toEqual([0])
  })
})
