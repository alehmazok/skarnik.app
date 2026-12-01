import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

type Row = { direction: string; external_id: number; text: string }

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

import { getIndexFiles, getSearchEngine, resetSearchIndex } from '../server-index'

beforeEach(() => {
  process.env.OFFLINE_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'index-'))
  resetSearchIndex()
  vi.restoreAllMocks()
  requests = 0
  table.splice(0, table.length, { direction: 'belrus', external_id: 1, text: 'дом' }, { direction: 'tsbm', external_id: 2, text: 'дуб' })
})

describe('saved search index', () => {
  it('lets a new process load the index without reading Supabase', async () => {
    const files = await getIndexFiles()
    expect(requests).toBeGreaterThan(0)
    resetSearchIndex()
    requests = 0
    const engine = await getSearchEngine()
    expect(requests).toBe(0)
    expect(engine.wordsOf('tsbm').map(w => w.text)).toEqual(['дуб'])
    expect((await getIndexFiles()).get('belrus')!.hash).toBe(files.get('belrus')!.hash)
  })

  it('refreshes a saved index that is a day old', async () => {
    await getSearchEngine()
    resetSearchIndex()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    await getSearchEngine()
    requests = 0
    table.push({ direction: 'belrus', external_id: 3, text: 'дым' })
    await getSearchEngine()
    await vi.waitFor(async () => expect((await getSearchEngine()).wordsOf('belrus')).toHaveLength(2))
    expect(requests).toBeGreaterThan(0)
  })
})
