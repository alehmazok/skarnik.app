import { shardResponse } from '@/lib/offline/shard-routes'

export const dynamic = 'force-dynamic'

/** `GET /offline-data/<dict>/<n>.ndjson`: one shard of an offline dictionary for the web app, gzipped (#24). */
export async function GET(_request: Request, { params }: { params: Promise<{ dict: string; file: string }> }) {
  const { dict, file } = await params
  return shardResponse(dict, file, 'web')
}
