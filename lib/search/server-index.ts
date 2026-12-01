import { createServerClient } from '@/lib/supabase'
import { DICT_DIRECTIONS, type DictDirection } from '@/lib/dict'
import { gunzipSync, gzipSync } from 'node:zlib'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { offlineDataDir } from '@/lib/offline/data-dir'
import { contentHash, encodeIndex } from '@/lib/offline/index-format'
import { SearchEngine, type IndexWord } from './engine'

/** PostgREST on Supabase returns at most 1,000 rows per request, so each request asks for 1,000 ids. */
const ID_SPAN = 1000
const CONCURRENCY = 8
/** Words change rarely (admin pushes); reload the index in the background once a day. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000

type Row = { external_id: number; text: string }

async function maxExternalId(dict: DictDirection): Promise<number> {
  const { data, error } = await createServerClient()
    .from('main_word')
    .select('external_id')
    .eq('direction', dict)
    .order('external_id', { ascending: false })
    .limit(1)
  if (error) throw new Error(`search index: max id of ${dict}: ${error.message}`)
  return (data?.[0] as Row | undefined)?.external_id ?? 0
}

async function fetchSpan(dict: DictDirection, from: number): Promise<IndexWord[]> {
  const { data, error } = await createServerClient()
    .from('main_word')
    .select('external_id,text')
    .eq('direction', dict)
    .gte('external_id', from)
    .lt('external_id', from + ID_SPAN)
    .limit(ID_SPAN)
  if (error) throw new Error(`search index: ${dict} from ${from}: ${error.message}`)
  return ((data ?? []) as Row[]).map(r => ({ dict, id: r.external_id, text: r.text }))
}

/** Every headword of the given dictionaries, read from `main_word` in id spans, a few requests at a time. */
export async function loadIndexWords(dicts: readonly DictDirection[] = DICT_DIRECTIONS): Promise<IndexWord[]> {
  const jobs: Array<() => Promise<IndexWord[]>> = []
  for (const dict of dicts) {
    const max = await maxExternalId(dict)
    for (let from = 0; from <= max; from += ID_SPAN) jobs.push(() => fetchSpan(dict, from))
  }
  const words: IndexWord[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        words.push(...(await job()))
      }
    }),
  )
  return words
}

/** One dictionary's offline index file, gzipped once per index load. */
export interface IndexFile {
  gzip: Buffer
  hash: string
  words: number
}

/** The index as the last process loaded it (#40): a restart reads this instead of the whole table from Supabase. */
interface SavedIndex {
  loadedAt: number
  /** `[dict, id, text]` per word. */
  words: Array<[DictDirection, number, string]>
}

const indexFile = () => path.join(offlineDataDir(), 'search-index.json.gz')

async function saveIndex(words: readonly IndexWord[], loadedAt: number): Promise<void> {
  const saved: SavedIndex = { loadedAt, words: words.map(w => [w.dict, w.id, w.text]) }
  const file = indexFile()
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, gzipSync(JSON.stringify(saved)))
  await rename(tmp, file)
}

async function readSavedIndex(): Promise<{ words: IndexWord[]; loadedAt: number } | null> {
  try {
    const saved = JSON.parse(gunzipSync(await readFile(indexFile())).toString('utf8')) as SavedIndex
    if (!Array.isArray(saved.words) || saved.words.length === 0 || typeof saved.loadedAt !== 'number') return null
    return { loadedAt: saved.loadedAt, words: saved.words.map(([dict, id, text]) => ({ dict, id, text })) }
  } catch {
    return null
  }
}

let current: { engine: SearchEngine; loadedAt: number; files?: Map<DictDirection, IndexFile> } | null = null
let loading: Promise<SearchEngine> | null = null

/** The first load of a process takes the saved index when there is one; later loads read Supabase. */
function load(): Promise<SearchEngine> {
  loading ??= (async () => {
    const saved = current ? null : await readSavedIndex()
    if (saved) {
      current = { engine: new SearchEngine(saved.words), loadedAt: saved.loadedAt }
      return current.engine
    }
    const words = await loadIndexWords()
    const loadedAt = Date.now()
    current = { engine: new SearchEngine(words), loadedAt }
    await saveIndex(words, loadedAt).catch(error => console.error('search index: cannot save', error))
    return current.engine
  })().finally(() => {
    loading = null
  })
  return loading
}

/**
 * The search engine over the whole index, held in memory for the life of the server process. The first
 * call waits for the load (the saved index, else about 15 s from Supabase); later calls get the loaded index
 * at once and refresh it in the background once it is a day old, counted from when Supabase was last read.
 */
export async function getSearchEngine(): Promise<SearchEngine> {
  if (!current) return load()
  if (Date.now() - current.loadedAt > MAX_AGE_MS && !loading) {
    load().catch(error => console.error('search index refresh failed', error))
  }
  return current.engine
}

/**
 * The offline index files, built from the same in-memory index that answers /api/search, so the installed
 * app and the server search the same words. Rebuilt whenever the index reloads (daily).
 */
/** Test hook: forgets the loaded index, as a new process would. */
export function resetSearchIndex(): void {
  current = null
  loading = null
}

export async function getIndexFiles(): Promise<Map<DictDirection, IndexFile>> {
  const engine = await getSearchEngine()
  const entry = current
  if (entry && entry.engine === engine && entry.files) return entry.files
  const files = new Map<DictDirection, IndexFile>()
  for (const dict of DICT_DIRECTIONS) {
    const words = engine.wordsOf(dict)
    const body = encodeIndex(words)
    files.set(dict, { gzip: gzipSync(body, { level: 9 }), hash: contentHash(body), words: words.length })
  }
  if (entry && entry.engine === engine) entry.files = files
  return files
}
