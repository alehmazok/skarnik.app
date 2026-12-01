/**
 * The offline dictionaries as the server hands them out: every word of `main_word`, cut into shards
 * (lib/offline/dictionary-format.ts) and gzipped, in two kinds built from the same rows:
 * - web shards, with the translation sanitized, for the installed web app (#24);
 * - app shards, with the raw translation, for skarnik_android and skarnik_ios (#40).
 *
 * The shards live on disk ({@link offlineDataDir}, a Docker volume on the VPS) with a small state file per
 * dictionary, so a restart or a redeploy loads them without reading Supabase again (#40: every full read
 * costs Supabase egress). Only the shard lists are held in memory; each download reads its file.
 * Rebuilt after {@link MAX_AGE_MS} (counted across restarts) and shard by shard when
 * `POST /api/revalidate-offline` says words changed.
 */
import { gzipSync } from 'node:zlib'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createServerClient } from '@/lib/supabase'
import { DICT_DIRECTIONS, type DictDirection } from '@/lib/dict'
import { redirectTarget } from '@/lib/seo'
import { sanitizeTranslation } from '@/lib/translation'
import { contentHash } from './index-format'
import {
  SHARD_SPAN,
  appShardPath,
  encodeAppShard,
  encodeShard,
  shardPath,
  type AppWord,
  type DictionaryManifest,
  type OfflineWord,
  type ShardInfo,
} from './dictionary-format'
import { offlineDataDir } from './data-dir'

/** PostgREST returns at most 1,000 rows per request. */
const ROWS_PER_REQUEST = 1000
const CONCURRENCY = 4
/** Sanitizing is synchronous; yield to the event loop this often so requests keep being served. */
const YIELD_EVERY = 250
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const STATE_FILE = 'state.json'

type Row = { external_id: number; text: string; stress: string | null; translation: string | null; redirect_to: string | null }

export type ShardKind = 'web' | 'app'

/** One shard as built: both kinds, gzipped. */
export interface BuiltShard {
  n: number
  web: { info: ShardInfo; gzip: Buffer }
  app: { info: ShardInfo; gzip: Buffer }
}

export interface ShardFile {
  info: ShardInfo
  gzip: Buffer
}

/** One shard on disk: the infos of both kinds; the file names follow from them ({@link fileName}). */
interface StoredShard {
  web: ShardInfo
  app: ShardInfo
}

interface DictionaryFiles {
  shards: Map<number, StoredShard>
  builtAt: number
}

/** What `<dir>/dictionaries/<dict>/state.json` holds. */
interface DictionaryState {
  builtAt: number
  shards: StoredShard[]
}

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve))

const dictDir = (dict: DictDirection) => path.join(offlineDataDir(), 'dictionaries', dict)

/** The hash in the name keeps a file that a running download reads untouched by a rebuild. */
const fileName = (kind: ShardKind, info: ShardInfo) => `${kind}-${info.n}-${info.hash}.ndjson.gz`

async function maxExternalId(dict: DictDirection): Promise<number> {
  const { data, error } = await createServerClient()
    .from('main_word')
    .select('external_id')
    .eq('direction', dict)
    .order('external_id', { ascending: false })
    .limit(1)
  if (error) throw new Error(`offline ${dict}: max id: ${error.message}`)
  return (data?.[0] as { external_id: number } | undefined)?.external_id ?? 0
}

async function fetchRows(dict: DictDirection, from: number): Promise<Row[]> {
  const { data, error } = await createServerClient()
    .from('main_word')
    .select('external_id,text,stress,translation,redirect_to')
    .eq('direction', dict)
    .gte('external_id', from)
    .lt('external_id', from + ROWS_PER_REQUEST)
    .limit(ROWS_PER_REQUEST)
  if (error) throw new Error(`offline ${dict} from ${from}: ${error.message}`)
  return (data ?? []) as Row[]
}

function packed(body: string, info: Omit<ShardInfo, 'bytes' | 'hash'>): { info: ShardInfo; gzip: Buffer } {
  const gzip = gzipSync(body, { level: 9 })
  return { info: { ...info, bytes: gzip.length, hash: contentHash(body) }, gzip }
}

/** Reads and encodes one shard. Throws on any Supabase error, so a half-empty shard is never served. */
export async function buildShard(dict: DictDirection, n: number): Promise<BuiltShard> {
  const starts = Array.from({ length: SHARD_SPAN / ROWS_PER_REQUEST }, (_, i) => n * SHARD_SPAN + i * ROWS_PER_REQUEST)
  const rows: Row[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < starts.length) {
        for (const row of await fetchRows(dict, starts[next++])) rows.push(row)
      }
    }),
  )
  const words: OfflineWord[] = []
  const appWords: AppWord[] = []
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % YIELD_EVERY === 0) await yieldToEventLoop()
    const row = rows[i]
    words.push({
      id: row.external_id,
      text: row.text,
      stress: row.stress || null,
      html: sanitizeTranslation(row.translation ?? ''),
      redirectTo: redirectTarget(row.redirect_to, dict),
    })
    appWords.push({
      id: row.external_id,
      stress: row.stress || null,
      translation: row.translation ?? '',
      redirect_to: row.redirect_to || null,
    })
  }
  return {
    n,
    web: packed(encodeShard(words), { n, words: words.length, path: shardPath(dict, n) }),
    app: packed(encodeAppShard(appWords), { n, words: appWords.length, path: appShardPath(dict, n) }),
  }
}

/** Writes a file so that no reader ever sees it half written. */
async function writeAtomically(file: string, data: Buffer | string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, file)
}

async function saveShard(dict: DictDirection, shard: BuiltShard): Promise<StoredShard> {
  const dir = dictDir(dict)
  await mkdir(dir, { recursive: true })
  for (const kind of ['web', 'app'] as const) {
    await writeAtomically(path.join(dir, fileName(kind, shard[kind].info)), shard[kind].gzip)
  }
  return { web: shard.web.info, app: shard.app.info }
}

/** Saves the shard list, then removes the files it no longer names (they are no longer served). */
async function saveState(dict: DictDirection, entry: DictionaryFiles): Promise<void> {
  const dir = dictDir(dict)
  await mkdir(dir, { recursive: true })
  const state: DictionaryState = { builtAt: entry.builtAt, shards: [...entry.shards.values()].sort((a, b) => a.web.n - b.web.n) }
  await writeAtomically(path.join(dir, STATE_FILE), JSON.stringify(state))
  const keep = new Set(state.shards.flatMap(s => [fileName('web', s.web), fileName('app', s.app)]))
  for (const name of await readdir(dir)) {
    if (name !== STATE_FILE && !keep.has(name)) await rm(path.join(dir, name), { force: true })
  }
}

/** A dictionary saved by an earlier process, or null when there is none or a file is missing. */
async function loadState(dict: DictDirection): Promise<DictionaryFiles | null> {
  try {
    const dir = dictDir(dict)
    const state = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8')) as DictionaryState
    const present = new Set(await readdir(dir))
    if (!state.shards.every(s => present.has(fileName('web', s.web)) && present.has(fileName('app', s.app)))) return null
    return { builtAt: state.builtAt, shards: new Map(state.shards.map(s => [s.web.n, s])) }
  } catch {
    return null
  }
}

const files = new Map<DictDirection, DictionaryFiles>()
let building: Promise<void> | null = null
let loadedFromDisk = false

async function buildDictionary(dict: DictDirection): Promise<DictionaryFiles> {
  const shardCount = Math.floor((await maxExternalId(dict)) / SHARD_SPAN) + 1
  const shards = new Map<number, StoredShard>()
  for (let n = 0; n < shardCount; n++) {
    const shard = await buildShard(dict, n)
    if (shard.web.info.words > 0) shards.set(n, await saveShard(dict, shard))
  }
  return { shards, builtAt: Date.now() }
}

/** Serves `entry` from now on and saves it for the next process. */
async function publish(dict: DictDirection, entry: DictionaryFiles): Promise<void> {
  files.set(dict, entry)
  await saveState(dict, entry)
}

/**
 * Loads what earlier processes saved (once), then builds every dictionary that is missing or too old, one
 * at a time (one build runs at once).
 */
function buildAll(force = false): Promise<void> {
  building ??= (async () => {
    if (!loadedFromDisk) {
      loadedFromDisk = true
      for (const dict of DICT_DIRECTIONS) {
        const saved = files.has(dict) ? null : await loadState(dict)
        if (saved) files.set(dict, saved)
      }
    }
    for (const dict of DICT_DIRECTIONS) {
      const current = files.get(dict)
      if (!force && current && Date.now() - current.builtAt <= MAX_AGE_MS) continue
      await publish(dict, await buildDictionary(dict))
    }
  })().finally(() => {
    building = null
  })
  return building
}

/** The shards of every dictionary. The first call waits for the load or build; later ones refresh in the background. */
export async function getDictionaryFiles(): Promise<Map<DictDirection, DictionaryFiles>> {
  if (DICT_DIRECTIONS.some(d => !files.has(d))) await buildAll()
  else if (DICT_DIRECTIONS.some(d => Date.now() - files.get(d)!.builtAt > MAX_AGE_MS)) {
    buildAll().catch(error => console.error('offline dictionaries refresh failed', error))
  }
  return files
}

/**
 * Whether every dictionary is ready. When not, starts the load or build (if none runs) and returns at once,
 * so a request right after a deploy gets a quick 503 instead of waiting for a whole build.
 */
export function dictionariesReady(): boolean {
  if (DICT_DIRECTIONS.every(d => files.has(d))) return true
  buildAll().catch(error => console.error('offline dictionaries build failed', error))
  return false
}

/** The manifest of the web shards (`kind` 'web') or of the app shards ('app'). */
export async function getDictionaryManifest(kind: ShardKind = 'web'): Promise<DictionaryManifest> {
  const all = await getDictionaryFiles()
  return {
    dicts: DICT_DIRECTIONS.map(dict => {
      const shards = [...all.get(dict)!.shards.values()].map(s => s[kind]).sort((a, b) => a.n - b.n)
      return {
        dict,
        words: shards.reduce((sum, s) => sum + s.words, 0),
        bytes: shards.reduce((sum, s) => sum + s.bytes, 0),
        shards,
      }
    }),
  }
}

export async function getShard(dict: DictDirection, n: number, kind: ShardKind = 'web'): Promise<ShardFile | null> {
  const stored = (await getDictionaryFiles()).get(dict)?.shards.get(n)
  if (!stored) return null
  const info = stored[kind]
  try {
    return { info, gzip: await readFile(path.join(dictDir(dict), fileName(kind, info))) }
  } catch (error) {
    // Removed by a rebuild that finished between the lookup and the read: the next request gets the new one.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Rebuilds the shards holding `ids` of `dict` (a new id past the last shard adds a shard), or the whole
 * dictionary when `ids` is empty. Returns the rebuilt shard numbers.
 */
export async function rebuildShards(dict: DictDirection, ids: readonly number[] = []): Promise<number[]> {
  if (building) await building.catch(() => {})
  const current = files.get(dict) ?? (await loadState(dict))
  if (!current || ids.length === 0) {
    const rebuilt = await buildDictionary(dict)
    await publish(dict, rebuilt)
    return [...rebuilt.shards.keys()]
  }
  const numbers = [...new Set(ids.map(id => Math.floor(id / SHARD_SPAN)))].sort((a, b) => a - b)
  const shards = new Map(current.shards)
  for (const n of numbers) {
    const shard = await buildShard(dict, n)
    if (shard.web.info.words > 0) shards.set(n, await saveShard(dict, shard))
    else shards.delete(n)
  }
  // Swap in one step, so a manifest never mixes old and new shards of one rebuild.
  await publish(dict, { shards, builtAt: current.builtAt })
  return numbers
}

/** Starts the load or build at server start (after the search index), so the first download does not wait. */
export function warmOfflineDictionaries(): void {
  if (!process.env.SUPABASE_URL) return
  buildAll().catch(error => console.error('offline dictionaries warm-up failed', error))
}

/** Test hook: forgets what is in memory, as a new process would. */
export function resetOfflineDictionaries(): void {
  files.clear()
  building = null
  loadedFromDisk = false
}
