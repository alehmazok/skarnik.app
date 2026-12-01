import { manifestResponse } from '@/lib/offline/shard-routes'

export const dynamic = 'force-dynamic'

/** `GET /offline-data/apps/manifest.json`: every app dictionary shard with its size and hash (#40). */
export async function GET() {
  return manifestResponse('app')
}
