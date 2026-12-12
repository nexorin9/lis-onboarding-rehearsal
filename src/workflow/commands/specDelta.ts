/**
 * Step 4「协议规范」onEnter 命令 — Task 30
 *
 * 进入协议规范步时：
 *  1) 加载 LIS 字典（`loadDictionary(hl7DictPath)`）— 院内规范的 baseline；
 *  2) 取该 device 最近一次上传的 pcap 文件记录（按上传时间倒序，从
 *     pcap_files 表），读 path；
 *  3) 调 readPcap() 拿到 PcapFrame[]；遍历 frame.tcpPayload →
 *     splitMllpFrames() → parseSegments() → 取首条 MLLP 帧里的 MSH/PID/
 *     OBR/OBX 段；
 *  4) 抠出 MSH-3/MSH-4/MSH-5/MSH-9/MSH-10/MSH-12（最常见的规范差异字段）、
 *     PID-3/PID-5/PID-8、OBR-2/OBR-4/OBR-7、OBX-3..OBX-11（前 6 条）；
 *  5) 喂入 ModelGateway.chat({...buildPromptBundle('specDelta')...})，让
 *     LLM 给出"该仪器 MSH 与院内规范差异点"草稿；
 *  6) 广播 STEP_TOOLBAR_CHANGED（payload 含 deltas[] + uncertainty + status
 *     + at + pcapSha256 + dictionaryVersion），客户端 SpecDeltaPanel 据此
 *     渲染差异表格 + 全勾按钮。
 *
 * 设计取舍：
 *  - 把字典路径放 ctx.config（不直接读 process.env）— 与现有 runStudyReply
 *    的写法一致，便于单测。
 *  - pcap 未上传时，**不**抛错：返回 status='degraded' + 友好 reason；
 *    让 WorkflowStepsService 把"未上传 pcap"显式告诉人工，而不让 LLM
 *    凭空编"差异点"。
 *  - LLM 仅产草稿；每条 delta 必须经信息科**逐项勾选确认**才能推进
 *    （与步骤 description 第 4 条一致）。
 *  - 不写库：本步的"确认结果"由 /api/workflow/diff-confirm 落
 *    onboarding_diff_confirmations 表（v3 migration），onEnter 只生成
 *    草稿。
 */

import { readFile } from 'node:fs/promises'

import { loadDictionary, lookupSegment, type MergedDictionary, type Hl7SegmentSpec } from '../../lis/dictionary.js'
import { PcapRepo } from '../../store/pcap.js'
import { readPcap, type PcapFrame } from '../../pcap/parser.js'
import { splitMllpFrames } from '../../pcap/mllp.js'
import { parseSegments, type Hl7Message } from '../../pcap/hl7v2.js'
import { buildPromptBundle } from '../../gateway/prompts.js'
import type { ModelResponse } from '../../gateway/types.js'
import type { OnEnterContext } from './studyReply.js'

export interface SpecDeltaConfig {
  /** LIS 字典文件目录根（含 hl7v2-segments.json + field-glossary.json）。 */
  hl7DictPath: string
}

export interface SpecDeltaItem {
  field: string
  baseline: string
  observed: string
  severity: 'blocker' | 'warning' | 'info'
}

export interface SpecDeltaResult {
  deltas: SpecDeltaItem[]
  uncertainty?: { uncertainty: boolean; reason: string }
}

/**
 * 抠出 MSH 段位扁平对象（与 HL7 v2.5.1 字段编号对齐）。
 * parseSegments 已把 MSH 段 fields[0] = 'MSH'，fields[1] = field-sep 自身，
 * fields[2] = encoding-chars，fields[3] = MSH-3，…，fields[12] = MSH-12。
 */
function summarizeMsh(msg: Hl7Message): Record<string, string> {
  const msh = msg.byType.get('MSH')?.[0]
  if (!msh) return {}
  const get = (idx: number): string => (idx < msh.fields.length ? (msh.fields[idx] ?? '').trim() : '')
  return {
    msh3: get(3), // sending application
    msh4: get(4), // sending facility
    msh5: get(5), // receiving application
    msh6: get(6), // receiving facility
    msh7: get(7), // message datetime
    msh9: get(9), // message type (e.g. OML^O39)
    msh10: get(10), // control id
    msh12: get(12), // version id (e.g. 2.5.1)
    encodingChars: get(2),
    fieldSep: get(1)
  }
}

function summarizePid(msg: Hl7Message): Record<string, string> {
  const pid = msg.byType.get('PID')?.[0]
  if (!pid) return {}
  const get = (idx: number): string => (idx < pid.fields.length ? (pid.fields[idx] ?? '').trim() : '')
  return {
    pid3: get(3), // patient identifier list
    pid5: get(5), // patient name
    pid8: get(8) // sex
  }
}

function summarizeObr(msg: Hl7Message): Record<string, string> {
  const obr = msg.byType.get('OBR')?.[0]
  if (!obr) return {}
  const get = (idx: number): string => (idx < obr.fields.length ? (obr.fields[idx] ?? '').trim() : '')
  return {
    obr2: get(2), // placer order number
    obr4: get(4), // universal service id (test code)
    obr7: get(7), // observation datetime
    obr22: get(22) // results status change datetime
  }
}

function summarizeObx(msg: Hl7Message, limit = 6): Array<Record<string, string>> {
  const list = msg.byType.get('OBX') ?? []
  return list.slice(0, limit).map((row) => {
    const get = (idx: number): string =>
      idx < row.fields.length ? (row.fields[idx] ?? '').trim() : ''
    return {
      obx3: get(3), // observation identifier
      obx4: get(4), // sub-id
      obx5: get(5), // observation value
      obx6: get(6), // units
      obx7: get(7), // reference range
      obx8: get(8), // abnormal flags
      obx11: get(11) // result status
    }
  })
}

/**
 * 找首条带 MSH 的 MLLP 帧（粘包/拆包场景下取第一条即可）。
 * 返回 null 表示未找到可解析的 HL7 消息。
 */
function extractFirstMessage(frames: PcapFrame[]): Hl7Message | null {
  for (const frame of frames) {
    const mllpFrames = splitMllpFrames(frame.tcpPayload)
    for (const m of mllpFrames) {
      if (!m.text || m.text.length < 4) continue
      // 用 parseSegments 兜底；解析失败/空集合时跳过本帧
      const msg = parseSegments(m.text)
      // 注：parseSegments 故意把 MSH 排除在 byType 之外（MSH 是"头"段，
      // 不参与后续按段位查询），所以这里必须直接看 segments[]。
      const hasMsh = msg.segments.some((s) => s.type === 'MSH')
      if (msg.segments.length > 0 && hasMsh) {
        return msg
      }
    }
  }
  return null
}

/**
 * 从字典里挑出 MSH/PID/OBR 段前几个常规范字段定义，作为 LLM 的
 * "baseline 期望"。OBX 字段表过大，列出数量上限 12 个 + 提示 LLM
 * 自行参考 dict.obxCodeIndex。
 */
function summarizeBaseline(dict: MergedDictionary): Record<string, unknown> {
  const msh = lookupSegment(dict, 'MSH')
  const pid = lookupSegment(dict, 'PID')
  const obr = lookupSegment(dict, 'OBR')

  const pickFields = (seg: Hl7SegmentSpec) => {
    return seg.fields.slice(0, 8).map((f) => ({
      id: f.id,
      name: f.name,
      type: f.type,
      required: f.required,
      length: f.length,
      comment: f.comment
    }))
  }

  const obxSamples = Array.from(dict.obxCodeIndex.entries())
    .slice(0, 8)
    .map(([code, e]) => ({
      code,
      name: e.name,
      unit: e.unit,
      referenceRange: e.referenceRange,
      category: e.category
    }))

  return {
    version: dict.version,
    delimiters: dict.delimiters,
    msh: msh ? { id: msh.id, name: msh.name, description: msh.description, fields: pickFields(msh) } : null,
    pid: pid ? { id: pid.id, name: pid.name, description: pid.description, fields: pickFields(pid) } : null,
    obr: obr ? { id: obr.id, name: obr.name, description: obr.description, fields: pickFields(obr) } : null,
    obxSample: obxSamples
  }
}

/**
 * 协议规范步 onEnter 命令：
 *   1) 加载 LIS 字典；
 *   2) 读 pcap_files 找该 device 的最近一条；不存在 → degraded；
 *   3) readPcap 解析 → 抠首条 MLLP 帧的 MSH/PID/OBR/OBX 字段摘要；
 *   4) gateway.chat(specDelta) 生成差异点草稿；
 *   5) pubsub.emit('STEP_TOOLBAR_CHANGED', {...})；
 *   6) 返回 ModelResponse-shape（status='ok'/'degraded'）。
 *
 * ctx.config 必须含 hl7DictPath（与 cfg / config.ts 对齐）。
 */
export async function runSpecDelta(
  deviceId: string,
  ctx: OnEnterContext & { config: SpecDeltaConfig }
): Promise<ModelResponse> {
  const startedAt = Date.now()

  // 1) 加载 LIS 字典
  let dict: MergedDictionary
  try {
    dict = loadDictionary(ctx.config.hl7DictPath)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(reason, 'dictionary-load-failed', startedAt)
  }

  // 2) 找最近一份 pcap
  const pcapRow = new PcapRepo(ctx.store).listByDevice(deviceId).slice(-1)[0] ?? null
  if (!pcapRow) {
    return degraded(
      `设备 ${deviceId} 尚未上传抓包文件（pcap_files 为空），无法做协议规范比对`,
      'pcap-not-uploaded',
      startedAt
    )
  }

  // 3) 读 pcap 字节 + 解析
  let buf: Buffer
  try {
    buf = await readFile(pcapRow.path)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(
      `pcap 文件读取失败（${pcapRow.path}）：${reason}`,
      'pcap-read-failed',
      startedAt
    )
  }

  let frames: PcapFrame[]
  try {
    frames = readPcap(buf)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(`pcap 解析失败：${reason}`, 'pcap-parse-failed', startedAt)
  }

  const firstMsg = extractFirstMessage(frames)
  if (!firstMsg) {
    return degraded(
      `pcap 中未找到可解析的 MLLP 帧（设备 ${deviceId}）`,
      'no-mllp-frame',
      startedAt
    )
  }

  const observed = {
    frameCount: frames.length,
    mshSummary: summarizeMsh(firstMsg),
    pidSummary: summarizePid(firstMsg),
    obrSummary: summarizeObr(firstMsg),
    obxSummaries: summarizeObx(firstMsg)
  }
  const baseline = summarizeBaseline(dict)

  // 4) 调网关
  const bundle = buildPromptBundle('specDelta')
  const userPayload = {
    deviceId,
    dictionaryVersion: dict.version,
    pcapSha256: pcapRow.sha256,
    baseline,
    observed
  }

  let response: ModelResponse
  try {
    response = await ctx.gateway.chat({
      deviceId,
      stepId: 'spec-delta',
      system: bundle.system,
      messages: [
        {
          role: 'user',
          content: JSON.stringify(userPayload, null, 2)
        }
      ],
      temperature: 0.2,
      maxTokens: 1024,
      responseSchema: bundle.responseSchema
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(reason, 'gateway-throw', startedAt)
  }

  // 5) 广播 STEP_TOOLBAR_CHANGED — 客户端 SpecDeltaPanel 据此渲染表格
  try {
    const parsedJson = (response.parsed ?? {}) as Partial<SpecDeltaResult>
    ctx.pubsub.emit('STEP_TOOLBAR_CHANGED', {
      deviceId,
      stepId: 'spec-delta',
      modelStatus: response.status,
      deltas: Array.isArray(parsedJson.deltas) ? parsedJson.deltas : [],
      uncertainty: parsedJson.uncertainty ?? null,
      pcapSha256: pcapRow.sha256,
      dictionaryVersion: dict.version,
      error: response.error ?? null,
      at: startedAt
    })
  } catch (ePub) {
    // eslint-disable-next-line no-console
    console.warn('[specDelta] pubsub emit failed:', ePub)
  }

  return response
}

function degraded(
  reason: string,
  fallback: string,
  startedAt: number
): ModelResponse {
  void fallback // 保留以备日志/埋点；DegReport schema 当前不承载 fallback 文本
  return {
    content: '',
    status: 'degraded',
    latencyMs: 0,
    usage: { promptTokens: null, completionTokens: null },
    parsed: null,
    error: reason,
    traceId: `spec-delta-degraded-${startedAt}`,
    systemHash: 'spec-delta-degraded',
    report: {
      kind: 'unknown',
      httpStatus: null,
      message: reason,
      systemHashShort: 'spec-delta',
      at: startedAt
    }
  }
}
