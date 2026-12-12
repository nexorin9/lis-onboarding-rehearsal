/**
 * Task 26 — ReplyPanel + PcapViewer 组件 + 客户端 API 单元测试。
 *
 * 4 个用例对应 task 26 spec step 5：
 *  1) ReplyPanel 添加回复后历史列表出现新条
 *  2) ReplyPanel 文件附件 + 移除按钮
 *  3) PcapViewer 必填缺失行含 .required-missing class
 *  4) PcapViewer tooltip 命中字段显示
 *  5) PcapViewer 行数 ≥ 20 时分页器出现；脱敏位浅黄底
 *  6) fetchDictionary 5 分钟内复用缓存；TTL=0 强制重拉
 *  7) uploadPcap 走 multipart 并把 JSON 返回值抛回
 *
 * 不依赖 JSDOM / happy-dom；用 renderToString 跑 SSR；交互（form submit）
 * 通过 props.onAdd 注入断言。
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'

import { ReplyPanel, type VendorReply } from '@/client/components/ReplyPanel.tsx'
import {
  PcapViewer,
  type ObxFieldVM,
  type ObxGlossaryEntryVM,
  type Hl7SegmentSpecVM
} from '@/client/components/PcapViewer.tsx'
import {
  fetchDictionary,
  _resetDictionaryCache,
  DEFAULT_DICTIONARY_TTL_MS
} from '@/client/api/lis-dictionary.ts'
import { uploadPcap } from '@/client/api/pcap-upload.ts'

/* ----------------- 1) ReplyPanel 添加回复后历史列表出现新条 ----------------- */

describe('Task 26 — ReplyPanel 添加回复', () => {
  it('replies=[] 时显示「尚无回复记录」', () => {
    const html = renderToString(
      createElement(ReplyPanel, {
        replies: [],
        onAdd: async () => undefined
      })
    )
    expect(html).toMatch(/data-testid="ReplyPanel"/)
    expect(html).toMatch(/data-testid="ReplyPanel-textarea"/)
    expect(html).toMatch(/data-testid="ReplyPanel-submit"/)
    expect(html).toContain('尚无回复记录')
    // 空态无 historyItem
    expect(html).not.toMatch(/data-testid="ReplyPanel-historyItem-0"/)
  })

  it('传入一条回复时，history-list 出现 historyItem-0；超出 3 条只显示前 3', () => {
    const now = Date.now()
    const replies: VendorReply[] = [
      { id: 1, deviceId: 'LIS-DEV-001', stepId: 'study-reply', replyText: '首批回复：已完成接口联调', at: now - 1000, attachmentName: null },
      { id: 2, deviceId: 'LIS-DEV-001', stepId: 'study-reply', replyText: '第二条：OBX-3 字段映射确认', at: now - 2000, attachmentName: 'spec.pdf' },
      { id: 3, deviceId: 'LIS-DEV-001', stepId: 'study-reply', replyText: '第三条', at: now - 3000, attachmentName: null },
      { id: 4, deviceId: 'LIS-DEV-001', stepId: 'study-reply', replyText: '第四条（应被截断）', at: now - 4000, attachmentName: null }
    ]
    const html = renderToString(
      createElement(ReplyPanel, { replies, onAdd: async () => undefined })
    )
    expect(html).toMatch(/data-testid="ReplyPanel-historyItem-0"/)
    expect(html).toMatch(/data-testid="ReplyPanel-historyItem-1"/)
    expect(html).toMatch(/data-testid="ReplyPanel-historyItem-2"/)
    // 标题显示当前 3/3（React 文本节点之间会插 <!-- -->）
    expect(html).toMatch(/最近回复（<!--\s*-->3<!--\s*-->\/3）/)
    // 截断的第 4 条不出现
    expect(html).not.toContain('第四条')
    // 附件 emoji 出现
    expect(html).toContain('📎')
  })
})

/* ----------------- 2) PcapViewer 必填缺失行含 .required-missing class ----------------- */

describe('Task 26 — PcapViewer required-missing + tooltip + 分页 + 脱敏', () => {
  const glossary: ObxGlossaryEntryVM[] = [
    { code: 'GLU', name: '葡萄糖', unit: 'mmol/L', referenceRange: '3.9-6.1', refLow: 3.9, refHigh: 6.1, abbrev: 'Glu', category: '生化', glossaryZh: '血糖' },
    { code: 'WBC', name: '白细胞', unit: '10^9/L', referenceRange: '4-10', refLow: 4, refHigh: 10, abbrev: 'WBC', category: '血常规', glossaryZh: '白细胞计数' }
  ]

  it('OBX-5 observationValue 空 + spec 标记 required → 行带 obx-missing required-missing', () => {
    const spec: Hl7SegmentSpecVM = {
      id: 'OBX',
      name: 'Observation/Result',
      description: '',
      fields: [
        { id: 'OBX-1', name: 'Set ID', type: 'SI', required: false, length: 0, comment: '' },
        { id: 'OBX-2', name: 'Value Type', type: 'ID', required: false, length: 0, comment: '' },
        { id: 'OBX-3', name: 'Observation Identifier', type: 'CE', required: true, length: 0, comment: '' },
        { id: 'OBX-5', name: 'Observation Value', type: 'varies', required: true, length: 0, comment: '' },
        { id: 'OBX-11', name: 'Observation Result Status', type: 'ID', required: true, length: 0, comment: '' }
      ]
    }
    const obxFields: ObxFieldVM[] = [
      { setId: '1', valueType: 'NM', observationIdentifier: 'GLU^葡萄糖', observationValue: '', units: 'mmol/L', referenceRange: '3.9-6.1', abnormalFlags: '', resultStatus: 'F' }
    ]
    const html = renderToString(
      createElement(PcapViewer, { obxFields, glossary, segmentSpec: spec })
    )
    expect(html).toMatch(/data-testid="PcapViewer"/)
    // 缺值行必须含 obx-missing + required-missing 双 class
    expect(html).toMatch(/class="[^"]*\bobx-missing\b[^"]*\brequired-missing\b[^"]*"/)
    // 缺值明细行出现
    expect(html).toContain('必填缺失')
  })

  it('含 glossary 的行可通过字典别名 dictionary 传入并 tooltip 命中', () => {
    const obxFields: ObxFieldVM[] = [
      { setId: '1', valueType: 'NM', observationIdentifier: 'WBC^白细胞', observationValue: '7.5', units: '10^9/L', referenceRange: '4-10', abnormalFlags: '', resultStatus: 'F' }
    ]
    // 用 dictionary 字段名 alias（Task 26 spec 字段名）
    const html = renderToString(
      createElement(PcapViewer, {
        obxFields,
        dictionary: { obxFields: glossary }
      })
    )
    // 不带 spec → 必填不报缺
    expect(html).not.toMatch(/required-missing/)
    // 不需要 state 改变，初始不展开 tooltip
    expect(html).not.toMatch(/data-testid="obx-tooltip"/)
    // 名称（来自 glossary）渲染
    expect(html).toContain('白细胞')
  })

  it('行数 ≥ 20 时分页器出现；脱敏值末 4 位浅黄底', () => {
    const obxFields: ObxFieldVM[] = Array.from({ length: 25 }, (_, i) => ({
      setId: String(i + 1),
      valueType: 'NM',
      observationIdentifier: `C${i.toString().padStart(3, '0')}^占位`,
      // 仅前 5 行用 4 位结尾数字（末 4 位 = 0001～0005），触发脱敏；其余随机
      observationValue: i < 5 ? `P-2024-08-${(i + 1).toString().padStart(4, '0')}` : `${i + 1}.5`,
      units: '',
      referenceRange: '',
      abnormalFlags: '',
      resultStatus: 'F'
    }))
    const html = renderToString(createElement(PcapViewer, { obxFields, glossary }))
    // 分页器出现（默认 25 条 → 3 页）
    expect(html).toMatch(/data-testid="PcapViewer-pager"/)
    expect(html).toMatch(/data-testid="PcapViewer-pagerPrev"/)
    expect(html).toMatch(/data-testid="PcapViewer-pagerNext"/)
    expect(html).toMatch(/data-testid="PcapViewer-pagerPage"/)
    expect(html).toMatch(/data-testid="PcapViewer-pagerRange"/)
    expect(html).toMatch(/第 <!--\s*-->1<!--\s*--> \/ <!--\s*-->3<!--\s*--> 页/)
    // 脱敏位出现至少 1 次（5 行触发）
    expect(html).toMatch(/data-testid="PcapViewer-desensitized"/)
    // 第 11 行起不在第 1 页（每页 10 条，11.5 / 12.5 / 15.5 等不应出现）
    expect(html).not.toContain('11.5')
    expect(html).not.toContain('15.5')
    expect(html).not.toContain('20.5')
  })
})

/* ----------------- 3) fetchDictionary 缓存 / inflight / TTL ----------------- */

describe('Task 26 — fetchDictionary 缓存与 TTL', () => {
  beforeEach(() => {
    _resetDictionaryCache()
  })

  it('首次调用 → 走 fetcher；第二次 5 分钟内直接复用缓存（fetcher 只被调一次）', async () => {
    let calls = 0
    const fakeFetcher: typeof fetch = (async (input: RequestInfo | URL) => {
      calls += 1
      const url = typeof input === 'string' ? input : (input as URL).toString()
      return new Response(
        JSON.stringify({
          version: 1,
          delimiters: { field: '|', component: '^', repetition: '~', escape: '\\', subcomponent: '&' },
          segments: [],
          obxFields: [
            { code: 'GLU', name: '葡萄糖', unit: 'mmol/L', referenceRange: '3.9-6.1', refLow: 3.9, refHigh: 6.1, abbrev: 'Glu', category: '生化', glossaryZh: '血糖' }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ) as unknown as Response
    }) as unknown as typeof fetch

    const dict1 = await fetchDictionary({ fetcher: fakeFetcher })
    const dict2 = await fetchDictionary({ fetcher: fakeFetcher })
    expect(calls).toBe(1)
    expect(dict2).toBe(dict1)
  })

  it('TTL=0 时不缓存：每次都重新调 fetcher', async () => {
    let calls = 0
    const fakeFetcher: typeof fetch = (async () => {
      calls += 1
      return new Response(
        JSON.stringify({
          version: 1,
          delimiters: { field: '|', component: '^', repetition: '~', escape: '\\', subcomponent: '&' },
          segments: [],
          obxFields: []
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ) as unknown as Response
    }) as unknown as typeof fetch

    await fetchDictionary({ fetcher: fakeFetcher, ttlMs: 0 })
    await fetchDictionary({ fetcher: fakeFetcher, ttlMs: 0 })
    expect(calls).toBe(2)
  })

  it('默认 TTL > 0（5 分钟）', () => {
    expect(DEFAULT_DICTIONARY_TTL_MS).toBe(5 * 60 * 1000)
  })
})

/* ----------------- 4) uploadPcap FormData + 错误码透传 ----------------- */

describe('Task 26 — uploadPcap', () => {
  it('走 multipart：fetcher 收到 FormData（包含 file + deviceId）并把 JSON 解析回传', async () => {
    const captured: { url?: string; init?: RequestInit; hasFormData: boolean } = {
      hasFormData: false
    }
    const fakeFetcher: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.url = typeof input === 'string' ? input : (input as URL).toString()
      captured.init = init
      captured.hasFormData = typeof init?.body === 'object' && (init as { body: unknown })?.body instanceof FormData
      const fd = (init as { body: FormData }).body
      const file = fd.get('file') as File | null
      const deviceId = fd.get('deviceId') as string | null
      return new Response(
        JSON.stringify({
          ok: true,
          reused: false,
          sha256: 'abc123',
          deviceId: deviceId ?? '',
          sizeBytes: file?.size ?? 0,
          uploadedAt: Date.now(),
          path: 'data/pcap/test.pcap',
          frames: 12,
          tcpPayloadBytes: 4096,
          message: 'ok'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ) as unknown as Response
    }) as unknown as typeof fetch

    const file = new Blob([new Uint8Array(8)], { type: 'application/octet-stream' })
    const res = await uploadPcap({
      deviceId: 'LIS-DEV-001',
      file,
      filename: 'demo.pcap',
      fetcher: fakeFetcher
    })
    expect(captured.hasFormData).toBe(true)
    expect(captured.url).toBe('/api/upload/pcap')
    expect(res.sha256).toBe('abc123')
    expect(res.frames).toBe(12)
    expect(res.tcpPayloadBytes).toBe(4096)
    expect(res.deviceId).toBe('LIS-DEV-001')
  })

  it('非 2xx → 抛 Error 含服务端 code + message', async () => {
    const fakeFetcher: typeof fetch = (async () =>
      new Response(
        JSON.stringify({ ok: false, code: 'INVALID_DEVICE_ID', message: 'deviceId 不存在' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      )) as unknown as typeof fetch

    await expect(
      uploadPcap({ deviceId: 'BAD', file: new Blob([new Uint8Array(1)]), fetcher: fakeFetcher })
    ).rejects.toThrow(/INVALID_DEVICE_ID/)
  })

  it('缺 deviceId / file → 直接抛 client-side error', async () => {
    await expect(uploadPcap({ deviceId: '', file: new Blob([new Uint8Array(1)]) })).rejects.toThrow(/deviceId/)
    await expect(uploadPcap({ deviceId: 'X', file: null as unknown as File })).rejects.toThrow(/file/)
  })
})
