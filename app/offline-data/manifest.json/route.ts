import { manifestResponse } from '@/lib/offline/shard-routes'

export const dynamic = 'force-dynamic'

/** `GET /offline-data/manifest.json`: every web offline dictionary shard with its size and hash (#24). */
export async function GET() {
  return manifestResponse('web')
}
