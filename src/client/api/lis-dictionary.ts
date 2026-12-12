/**
 * 浏览器侧 LIS 字典客户端（Task 26 wiring）。
 *
 * - 调用 `GET /api/lis/dictionary` 拉取合并后的段位 + OBX 释义；
 * - 进程内模块级缓存，默认 5 分钟 TTL；
 * - 解析失败 → 抛 Error 让上层展示给用户，缓存里只放成功响应。
 * - 单元测试可注入 `_resetDictionaryCache()` 清空。
 */

import type { MergedDictionary } from '../../lis/dictionary.js'

/** 默认缓存时长 5 分钟（毫秒）。 */
export const DEFAULT_DICTIONARY_TTL_MS = 5 * 60 * 1000

interface DictionaryCacheEntry {
  readonly dict: MergedDictionary
  readonly expiresAt: number
}

let cache: DictionaryCacheEntry | null = null
let inflight: Promise<MergedDictionary> | null = null

export interface FetchDictionaryOptions {
  /** 覆盖默认 TTL；测试里可设为 0 强制下次重新拉。 */
  ttlMs?: number
  /** 注入 fetch；测试里可换为 mock；默认用全局 fetch。 */
  fetcher?: typeof fetch
  /** 覆盖请求 URL；默认走同源 `/api/lis/dictionary`。 */
  url?: string
}

/**
 * 拉取 LIS 字典，5 分钟内复用缓存。
 * 多次并发调用会合并为同一次 fetch（inflight 复用）。
 */
export async function fetchDictionary(opts: FetchDictionaryOptions = {}): Promise<MergedDictionary> {
  const now = Date.now()
  const ttl = opts.ttlMs ?? DEFAULT_DICTIONARY_TTL_MS
  // TTL=0 表示「强制重拉」/ 测试绕过；其它情况走缓存
  if (ttl > 0 && cache && cache.expiresAt > now) {
    return cache.dict
  }
  if (inflight) return inflight

  const fetcher = opts.fetcher ?? (typeof fetch !== 'undefined' ? fetch : undefined)
  if (!fetcher) {
    throw new Error('fetch is not available; provide opts.fetcher in non-browser env')
  }
  const url = opts.url ?? '/api/lis/dictionary'

  inflight = (async () => {
    try {
      const res = await fetcher(url, { method: 'GET', headers: { Accept: 'application/json' } })
      if (!res.ok) {
        throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`)
      }
      const data = (await res.json()) as MergedDictionary
      if (!data || typeof data !== 'object' || !Array.isArray(data.obxFields)) {
        throw new Error('dictionary response missing obxFields array')
      }
      if (ttl > 0) {
        cache = { dict: data, expiresAt: Date.now() + ttl }
      }
      return data
    } finally {
      inflight = null
    }
  })()

  return inflight
}

/** 测试用：清空缓存 + inflight。 */
export function _resetDictionaryCache(): void {
  cache = null
  inflight = null
}

/** 内部状态只读快照，便于单测断言。 */
export function _getDictionaryCacheState(): { hasCache: boolean; inflight: boolean; expiresAt: number | null } {
  return {
    hasCache: cache !== null,
    inflight: inflight !== null,
    expiresAt: cache ? cache.expiresAt : null
  }
}
