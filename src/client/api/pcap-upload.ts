/**
 * 浏览器侧 pcap 上传客户端（Task 26 wiring）。
 *
 * - 用 FormData 装载 file + deviceId，POST /api/upload/pcap；
 * - 服务端 multer 落盘 + sha256 幂等；
 * - 失败 → 抛 Error，消息含服务端 code + message，便于 toast 反馈。
 * - 单元测试可注入 fetcher 验证请求形态。
 */

export interface PcapUploadResponse {
  ok: boolean
  reused: boolean
  sha256: string
  deviceId: string
  sizeBytes: number
  uploadedAt: number
  path: string
  frames: number
  tcpPayloadBytes: number
  message: string
}

export interface PcapUploadOptions {
  deviceId: string
  file: File | Blob
  /** 文件原名；如不传则用 file.name 或 'pcap.bin' */
  filename?: string
  /** 注入 fetch；测试可换为 mock。 */
  fetcher?: typeof fetch
  /** 覆盖 URL；默认同源 `/api/upload/pcap`。 */
  url?: string
  /** abort signal，UI 可取消。 */
  signal?: AbortSignal
  /** 进度回调（浏览器 fetch + ReadableStream 模式才生效；当前实现不支持进度条）。 */
  onProgress?: (uploaded: number, total: number) => void
}

/**
 * 上传 pcap。返回值含 sha256 + frames + tcpPayloadBytes；UI 可把 frames 喂给 PcapViewer。
 */
export async function uploadPcap(opts: PcapUploadOptions): Promise<PcapUploadResponse> {
  if (!opts.deviceId) {
    throw new Error('deviceId 必填')
  }
  if (!opts.file) {
    throw new Error('file 必填')
  }
  const fetcher = opts.fetcher ?? (typeof fetch !== 'undefined' ? fetch : undefined)
  if (!fetcher) {
    throw new Error('fetch is not available; provide opts.fetcher in non-browser env')
  }
  const url = opts.url ?? '/api/upload/pcap'

  const form = new FormData()
  const filename = opts.filename ?? (opts.file instanceof File ? opts.file.name : 'pcap.bin')
  form.append('file', opts.file, filename)
  form.append('deviceId', opts.deviceId)

  const res = await fetcher(url, {
    method: 'POST',
    body: form,
    signal: opts.signal
  })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    body = { message: text }
  }
  if (!res.ok) {
    const code = typeof body.code === 'string' ? body.code : `HTTP_${res.status}`
    const msg = typeof body.message === 'string' ? body.message : res.statusText
    throw new Error(`[${code}] ${msg}`)
  }
  return body as unknown as PcapUploadResponse
}

/**
 * 上传完成后由 sha256 + 抓到的 TCP 帧再调一次内部解析。
 * 当前实现：直接调 /api/upload/pcap；解析由服务端做完，UI 拿到 frames。
 * 预留的客户端 fallback：当服务端没解析时，UI 可自己用 pcap parser 再跑一次。
 */
export interface ParsedPcap {
  sha256: string
  frames: number
  tcpPayloadBytes: number
}
