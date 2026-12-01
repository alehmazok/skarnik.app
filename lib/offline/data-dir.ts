import path from 'node:path'

/**
 * Where the server keeps the offline shards and the search index between restarts (#40): `OFFLINE_DATA_DIR`,
 * else `data/` in the working directory (`/app/data` in the Docker image, a volume on the VPS).
 */
export function offlineDataDir(): string {
  return process.env.OFFLINE_DATA_DIR || path.join(process.cwd(), 'data')
}
