import { NextResponse } from 'next/server'
import { isValidDict } from '@/lib/dict'
import { SHARD_CONTENT_TYPE, parseShardFile } from './dictionary-format'
import { dictionariesReady, getDictionaryManifest, getShard, type ShardKind } from './server-dictionaries'

/** Seconds a client waits before asking again while the server builds the dictionaries (about a minute). */
export const BUILDING_RETRY_AFTER = 20

/**
 * A manifest of every shard with its size and hash. Right after a first deploy the dictionaries are still
 * being built: answer 503 with Retry-After at once instead of holding the request for a minute or more
 * (Cloudflare gives up at 100 s).
 */
export async function manifestResponse(kind: ShardKind): Promise<Response> {
  if (!dictionariesReady()) {
    return new Response('building', {
      status: 503,
      headers: { 'Retry-After': String(BUILDING_RETRY_AFTER), 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
    })
  }
  try {
    return NextResponse.json(await getDictionaryManifest(kind), {
      headers: { 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' },
    })
  } catch (error) {
    console.error('offline dictionaries unavailable', error)
    return new Response('unavailable', { status: 503 })
  }
}

/** One shard, gzipped, with its hash, so the client can check it against the manifest it read. */
export async function shardResponse(dict: string, file: string, kind: ShardKind): Promise<Response> {
  const n = parseShardFile(file)
  if (!isValidDict(dict) || n === null) return new Response('not found', { status: 404 })
  let shard
  try {
    shard = await getShard(dict, n, kind)
  } catch (error) {
    console.error('offline dictionaries unavailable', error)
    return new Response('unavailable', { status: 503 })
  }
  if (!shard) return new Response('not found', { status: 404 })
  return new Response(new Uint8Array(shard.gzip), {
    headers: {
      'Content-Type': SHARD_CONTENT_TYPE,
      'Content-Encoding': 'gzip',
      'Content-Length': String(shard.gzip.length),
      'X-Content-Hash': shard.info.hash,
      'Cache-Control': 'no-cache',
      'X-Robots-Tag': 'noindex',
    },
  })
}
