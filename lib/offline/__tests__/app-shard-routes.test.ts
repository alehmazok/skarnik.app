import { describe, it, expect, vi } from 'vitest'
import { gzipSync } from 'node:zlib'

const server = vi.hoisted(() => ({ dictionariesReady: vi.fn(() => true), getDictionaryManifest: vi.fn(), getShard: vi.fn() }))
vi.mock('@/lib/offline/server-dictionaries', () => server)

import { GET as manifest } from '@/app/offline-data/apps/manifest.json/route'
import { GET as shard } from '@/app/offline-data/apps/[dict]/[file]/route'

describe('app dictionary routes', () => {
  it('answer the app manifest', async () => {
    server.getDictionaryManifest.mockResolvedValue({ dicts: [] })
    const response = await manifest()
    expect(response.status).toBe(200)
    expect(server.getDictionaryManifest).toHaveBeenCalledWith('app')
  })

  it('serve an app shard gzipped with its hash', async () => {
    const gzip = gzipSync('{"id":1}\n')
    server.getShard.mockResolvedValue({ info: { n: 0, words: 1, bytes: gzip.length, hash: 'h', path: '' }, gzip })
    const response = await shard(new Request('https://skarnik.app/'), { params: Promise.resolve({ dict: 'tsbm', file: '0.ndjson' }) })
    expect(server.getShard).toHaveBeenCalledWith('tsbm', 0, 'app')
    expect(response.headers.get('Content-Encoding')).toBe('gzip')
    expect(response.headers.get('X-Content-Hash')).toBe('h')
  })

  it('answer 404 for an unknown dictionary', async () => {
    const response = await shard(new Request('https://skarnik.app/'), { params: Promise.resolve({ dict: 'xx', file: '0.ndjson' }) })
    expect(response.status).toBe(404)
  })
})
