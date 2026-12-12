/**
 * HL7 v2 段位解析器 — Task 7 核心 3
 *
 * 把 MLLP 帧里的 HL7 v2.x 字符串切成段（segment，按 \r 分隔），
 * 再把每段按字段分隔符（默认 | ）切字段。
 *
 * 段位基本约定（HL7 v2.5.1）：
 *   - 段间用 \r（CR, 0x0D）分隔；段内字段用 |；组件用 ^；子组件用 &；重复用 ~。
 *   - MSH 是「特殊段」：它的字段 1 是字段分隔符本身（|），字段 2 是编码字符（^~\&）。
 *     因此 MSH 的字段索引比其它段「看起来」多 1（其它段「第一个」就是 PID-1）。
 *     我们的实现统一按 HL7 文档字段编号：MSH 内部从第 4 段起开始按 | 切，
 *     即解析出 `MSH-1 = '|'`、`MSH-2 = '^~\\&'`、`MSH-3 = sendingApp`、…。
 *   - PID 段：PID-3 = Patient Identifier List、 PID-5 = Patient Name。
 *
 * 患者标识脱敏（信息科真实抓包常见风险）：
 *   - PID-3：保留前 6 字符 + "****" + 后 4 字符；不足 11 字符则整段全 mask。
 *   - PID-5：保留姓氏首字（PID-5 通常是 `张^三` 形式），其余置 `*`。
 *     PID-5 还会被 ^ 切成组件，本函数把姓氏首字定位到第一个组件的首字符。
 *
 * 模型在「抓包分析」步会用脱敏后的 OBX 段位做 NAK 归因；这是「草稿」输入，
 * step 推进、协议规范、试运行判定仍由信息科人工点确认（守 spec.md 责任边界）。
 */

export const HL7_FIELD_SEP = '|'
export const HL7_COMPONENT_SEP = '^'
export const HL7_REPETITION_SEP = '~'
export const HL7_ESCAPE_CHAR = '\\'
export const HL7_SUBCOMPONENT_SEP = '&'

/** 段 → 字段数组（按 | 切）。 */
export type Hl7Field = string

/** 解析结果：按段 id 索引的字段集合。 */
export interface Hl7Message {
  /** 字段分隔符（取自 MSH-1 实际值，默认 |） */
  fieldSep: string
  /** 编码字符（取自 MSH-2） */
  encodingChars: string
  /** 段集合（按出现顺序；同段多次出现都保留，例如多组 OBX） */
  segments: Hl7Segment[]
  /** 按段 id 索引的段列表（不含 MSH 自身） */
  byType: Map<string, Hl7Segment[]>
}

export interface Hl7Segment {
  /** 段 id（MSH/PID/OBR/OBX/…） */
  type: string
  /** 字段数组；index 0 是段 id 本身（沿用 HL7 文档习惯） */
  fields: Hl7Field[]
}

/** OBX 字段结构化解析（按院内习惯保留 setId / valueType / identifier / value 等）。 */
export interface ObxField {
  setId: string
  valueType: string
  observationIdentifier: string
  observationValue: string
  units: string
  referenceRange: string
  abnormalFlags: string
  resultStatus: string
}

/** 解析 HL7 v2.x 字符串为段集合。 */
export function parseSegments(payload: string): Hl7Message {
  const fieldSep = HL7_FIELD_SEP
  const encodingChars = `^~\\&` // 默认；如果 MSH 里实际不同，用 MSH-2 覆盖
  const segmentTexts = payload.split('\r').map((s) => s.trim()).filter((s) => s.length > 0)
  const segments: Hl7Segment[] = []
  for (const segText of segmentTexts) {
    const type = segText.slice(0, 3)
    if (type === 'MSH') {
      // MSH 段：MSH|<fieldSep><encodingChars>|<MSH-3>|<MSH-4>|...
      // 第 4 字符（index 3）是字段分隔符；字段切分需从第 4 字符开始按 | 切
      if (segText.length < 4) {
        segments.push({ type, fields: [type] })
        continue
      }
      const actualFieldSep = segText[3]
      // 字段切分时把 MSH 头 4 字符保留为「MSH-1 = 字段分隔符」；
      // 后续按 actualFieldSep 切：第 1 段 = 字段分隔符本身、第 2 段 = 编码字符、…
      const rest = segText.slice(4)
      const splitFields = rest.split(actualFieldSep)
      // fields[0] = type 'MSH'；fields[1] = 字段分隔符；fields[2] = 编码字符；fields[3] = MSH-3 ...
      const fields: Hl7Field[] = [type, actualFieldSep]
      // splitFields[0] = 编码字符（因为切掉了 'MSH' + fieldSep 之后剩下的第一段）
      // splitFields[1] = MSH-3，splitFields[2] = MSH-4 ...
      fields.push(splitFields[0] ?? '')
      for (let i = 1; i < splitFields.length; i++) {
        fields.push(splitFields[i] ?? '')
      }
      segments.push({ type, fields })
    } else {
      // 普通段：第 0 段是 type，后面的按 | 切
      const fields = segText.split(fieldSep)
      segments.push({ type, fields })
    }
  }
  const byType = new Map<string, Hl7Segment[]>()
  for (const seg of segments) {
    if (seg.type === 'MSH') continue
    const list = byType.get(seg.type) ?? []
    list.push(seg)
    byType.set(seg.type, list)
  }
  // 提取 MSH 实际的 encodingChars（如 '^~\&'）供后续需要
  let actualEncoding = encodingChars
  const msh = segments.find((s) => s.type === 'MSH')
  if (msh && msh.fields[2]) actualEncoding = msh.fields[2]
  return { fieldSep, encodingChars: actualEncoding, segments, byType }
}

/** 把 HL7 字段（HL7 文档编号）按段类型 + 字段编号取值。MSH 段从这里走会得到修正后的索引。 */
export function getField(msg: Hl7Message, segType: string, fieldIndex: number): string | null {
  const list = msg.byType.get(segType)
  if (!list || list.length === 0) return null
  // 非 MSH：fields[0] = segType，fields[1] = field-1，fields[2] = field-2，…
  // HL7 文档编号 = fields index - 0（segType 占用 index 0，field 1 在 index 1）
  // 因此 fieldIndex 对应 fields[fieldIndex]
  const seg = list[0]
  const val = seg.fields[fieldIndex]
  if (val === undefined || val === '') return null
  return val
}

/** 提取所有 OBX 段，结构化为院内习惯形态。 */
export function extractObxFields(msg: Hl7Message): ObxField[] {
  const list = msg.byType.get('OBX') ?? []
  return list.map((seg) => {
    // OBX 段（HL7 v2.5）：
    //   fields[0]='OBX' 自身
    //   fields[1]=OBX-1 setId
    //   fields[2]=OBX-2 valueType
    //   fields[3]=OBX-3 Observation Identifier
    //   fields[4]=OBX-4 Observation Sub-ID（子标识，可空）
    //   fields[5]=OBX-5 Observation Value（检测值）
    //   fields[6]=OBX-6 Units（单位）
    //   fields[7]=OBX-7 Reference Range（参考区间）
    //   fields[8]=OBX-8 Abnormal Flags（异常标志）
    //   fields[9]=OBX-9 Observation Result Status（结果状态）
    return {
      setId: seg.fields[1] ?? '',
      valueType: seg.fields[2] ?? '',
      observationIdentifier: seg.fields[3] ?? '',
      observationValue: seg.fields[5] ?? '',
      units: seg.fields[6] ?? '',
      referenceRange: seg.fields[7] ?? '',
      abnormalFlags: seg.fields[8] ?? '',
      resultStatus: seg.fields[9] ?? ''
    }
  })
}

/**
 * PID-3（Patient Identifier List）按位置脱敏：
 *   - 长度 ≥ 11：前 6 + '****' + 后 4；
 *   - 不足 11：整段置 '****'（不暴露任何字符）。
 */
export function desensitizePid3(value: string): string {
  if (!value) return '****'
  if (value.length < 11) return '****'
  return value.slice(0, 6) + '****' + value.slice(-4)
}

/**
 * PID-5（Patient Name）按位置脱敏：
 *   - 保留姓氏首字（PID-5 通常是 `张^三` 形式，首字 = 第一个组件首字符 = 姓氏）；
 *   - 其余全部字符（包括 ^ 与名字部分）置 '*'；
 *   - PID-5 缺值 → '****'。
 * 例：张^三 → 张**（3 字符 → 1 + 2 个 *）；张 → 张（仅 1 字符，无可脱敏的剩余）
 */
export function desensitizePid5(value: string): string {
  if (!value) return '****'
  const firstComponent = value.split(HL7_COMPONENT_SEP)[0] ?? ''
  if (firstComponent.length === 0) return '****'
  const surname = firstComponent[0]
  // 剩余字符数 = 整个 value 减 1（保留姓氏首字后全 mask，含 ^ 和 given name）
  const restLength = value.length - 1
  if (restLength <= 0) return surname
  return surname + '*'.repeat(restLength)
}

/** 工具：把 PID 段位同时脱敏后输出（直接覆盖在 msg.segments 上原位脱敏；不改 byType 引用）。 */
export function desensitizePatientIdentifiers(msg: Hl7Message): Hl7Message {
  const newSegments = msg.segments.map((seg) => {
    if (seg.type !== 'PID') return seg
    const fields = seg.fields.slice()
    // PID 段：fields[0]='PID'，fields[1]=PID-1, fields[2]=PID-2, fields[3]=PID-3, fields[4]=PID-4, fields[5]=PID-5
    if (fields[3] !== undefined) fields[3] = desensitizePid3(fields[3])
    if (fields[5] !== undefined) fields[5] = desensitizePid5(fields[5])
    return { type: seg.type, fields }
  })
  const byType = new Map<string, Hl7Segment[]>()
  for (const seg of newSegments) {
    if (seg.type === 'MSH') continue
    const list = byType.get(seg.type) ?? []
    list.push(seg)
    byType.set(seg.type, list)
  }
  return { fieldSep: msg.fieldSep, encodingChars: msg.encodingChars, segments: newSegments, byType }
}
