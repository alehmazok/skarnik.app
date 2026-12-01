import { shardResponse } from '@/lib/offline/shard-routes'

export const dynamic = 'force-dynamic'

/**
 * `GET /offline-data/apps/<dict>/<n>.ndjson`: one shard for skarnik_android and skarnik_ios, with the raw
 * translation HTML, gzipped (#40). See `encodeAppShard` in lib/offline/dictionary-format.ts.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ dict: string; file: string }> }) {
  const { dict, file } = await params
  return shardResponse(dict, file, 'app')
}
