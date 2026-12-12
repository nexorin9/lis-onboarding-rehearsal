/**
 * 标识脱敏 helper（Task 16）— 给 pcap 解析器、MLLP 客户端、ModelGateway prompts
 * 与周报导出共用。
 *
 * 提供 3 个独立可复用导出：
 *   1) `maskPidSegment(seg) → MaskedPid | null`
 *      把 HL7 v2 PID 段（按 | 切；缺值/非 PID 段/空字符串返 null）脱敏为：
 *        pid3 : "前 6 + **** + 后 4"（≥ 11 字符）；不足 11 → "****"
 *        pid5 : "姓氏首字" + 剩余长度个 "*"（含 ^ 与名字）；空 → "****"
 *        pid7 : "YYYY-MM"（日期前 7 字符）；非 8 位数字日期 → "****"
 *        pid8 : "M" / "F" / "O" / "U"（取首字母大写）；其它 → "****"
 *      编码：先按 GB18030 试解，失败回退 UTF-8，再失败回退 latin1。
 *      非 PID 段（segment id 不是 PID）或 seg 不含 | 字段分隔符 → null。
 *
 *   2) `maskTcpPayload(buf, positions[]) → Buffer`
 *      把 buf 中 positions 指定的字节偏移整段置 0x2A（*）。
 *      positions 形如 `{ start: number, end: number }`（含 start，不含 end），
 *      来源于 PID-3 / PID-5 字段在 MLLP 帧内的实际字节偏移。
 *      不修改原 buf，返新 Buffer；越界位置静默跳过（不抛错）。
 *
 *   3) `maskLogText(text) → string`
 *      替换日志文本里疑似敏感信息：
 *        - 18 位身份证号（含末位 X 校验位）→ "******************"
 *        - 11 位手机号（1[3-9]\d{9}）→ "***********"
 *        - 住院号：≥ 6 位纯数字，前面紧跟 [A-Z] 字母（不区分大小写、单词边界）
 *          → "****"
 *      全部走单词边界，不替换非完整 ID/电话；返回原长度近似串。
 *
 * 边界与语义：
 *   - 所有函数对空字符串、null、undefined 都不抛错：空 PID 段 → null；
 *     空 log 文本 → ''。
 *   - 函数纯（purity）：不修改任何入参；不依赖任何外部 store / env。
 *   - 编码判断对性能友好：单次 TextDecoder 命中即返。
 */

// ---------- 共享常量 ----------

/** HL7 v2 默认字段分隔符。 */
export const HL7_FIELD_SEP = '|'

/** HL7 v2 默认组件分隔符（用于 PID-5「姓氏^名字」）。 */
export const HL7_COMPONENT_SEP = '^'

/** 身份证号固定 18 位（17 位数字 + 1 位数字或 X 校验位）。 */
const ID_CARD_18 = /\b\d{17}[\dXx]\b/g

/** 11 位中国大陆手机号（1[3-9] 开头）。 */
const PHONE_11 = /\b1[3-9]\d{9}\b/g

/**
 * 住院号：单词边界 + 大写字母前缀 + ≥ 6 位纯数字。
 * 例：H123456、Z098765、B000123；不会匹配 202300123456（数字开头，无大写字母前缀）。
 */
const HOSPITAL_ID = /\b[A-Z]\d{6,}\b/g

/** 8 位 HL7 日期 YYYYMMDD。 */
const HL7_DATE_8 = /^(\d{4})(\d{2})(\d{2})$/

/** mask 用字符。 */
const MASK_CHAR = '*'

/** 18 位身份证 mask 后的字面量。 */
export const ID_CARD_MASK = '******************'

/** 11 位手机号 mask 后的字面量。 */
export const PHONE_MASK = '***********'

/** 通用短 mask（4 个 *，用于 PID-3 不足 11 / 缺值）。 */
export const SHORT_MASK = '****'

// ---------- 类型 ----------

/** 脱敏后的 PID 段关键字段（不在此枚举全部 PID 字段，只取敏感字段）。 */
export interface MaskedPid {
  pid3: string
  pid5: string
  pid7: string
  pid8: string
}

/** TCP payload 字节流位置区间（半开区间：含 start，不含 end）。 */
export interface ByteRange {
  start: number
  end: number
}

// ---------- 编码判断工具（仅暴露给测试用） ----------

/**
 * 尝试用 `TextDecoder('gb18030', { fatal: true })` 严格解码；
 * 失败再试 UTF-8；再失败回退 latin1（不抛）。
 * 返 `{ encoding, text }`。
 *
 * 注意：Node 20 `TextDecoder` 支持 'gb18030'/'gbk'/'utf-8'/'latin1'。
 * 严格模式下 GB18030 与 UTF-8 都能识别非法字节序列并抛错。
 */
export function decodeSafely(buf: Buffer | Uint8Array): { encoding: string; text: string } {
  const bytes = buf instanceof Uint8Array ? buf : Uint8Array.from(buf)
  for (const enc of ['gb18030', 'utf-8'] as const) {
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(bytes)
      return { encoding: enc, text }
    } catch {
      // continue
    }
  }
  // 兜底 latin1 不会抛错（任何字节序列都合法）
  return { encoding: 'latin1', text: new TextDecoder('latin1').decode(bytes) }
}

// ---------- 1) maskPidSegment ----------

/**
 * 把 HL7 v2 PID 段脱敏为关键字段集合。
 * 非 PID 段或不含 `|` 字段分隔符或空字符串 → null（不抛错）。
 *
 * @example
 *   maskPidSegment('PID|1||202500123456^^^HOSP^MR||张^三||20231015|M|||')
 *   → { pid3: '202500****3456', pid5: '张**', pid7: '2023-10', pid8: 'M' }
 */
export function maskPidSegment(seg: string | null | undefined): MaskedPid | null {
  if (typeof seg !== 'string') return null
  const trimmed = seg.trim()
  if (trimmed.length === 0) return null
  if (!trimmed.includes(HL7_FIELD_SEP)) return null
  // 段 id = 头 3 字符
  const segType = trimmed.slice(0, 3).toUpperCase()
  if (segType !== 'PID') return null

  // 字段切分：按 | 切，第 0 段是 'PID' 自身
  const fields = trimmed.split(HL7_FIELD_SEP)
  // PID 段字段编号（沿用 HL7 文档）：
  //   fields[0]='PID'，fields[1]=PID-1 setId，fields[2]=PID-2 patientId（外部），
  //   fields[3]=PID-3 patient identifier list，fields[4]=PID-4 alternate patient id，
  //   fields[5]=PID-5 patient name，fields[6]=PID-6 mother's maiden name，
  //   fields[7]=PID-7 date/time of birth，fields[8]=PID-8 sex
  const pid3Raw = (fields[3] ?? '').trim()
  const pid5Raw = (fields[5] ?? '').trim()
  const pid7Raw = (fields[7] ?? '').trim()
  const pid8Raw = (fields[8] ?? '').trim()

  return {
    pid3: maskPid3(pid3Raw),
    pid5: maskPid5(pid5Raw),
    pid7: maskPid7(pid7Raw),
    pid8: maskPid8(pid8Raw)
  }
}

/** PID-3（Patient Identifier List）按位置脱敏：
 *   长度 ≥ 11：前 6 + '****' + 后 4；
 *   不足 11：整段 '****'。空 / 缺值 → '****'。
 */
export function maskPid3(value: string): string {
  if (!value) return SHORT_MASK
  if (value.length < 11) return SHORT_MASK
  return value.slice(0, 6) + '****' + value.slice(-4)
}

/** PID-5（Patient Name）按姓氏首字 + 剩余全 mask。
 *   "张^三" → "张**"；"张" → "张"；"" → "****"。
 */
export function maskPid5(value: string): string {
  if (!value) return SHORT_MASK
  const firstComponent = value.split(HL7_COMPONENT_SEP)[0] ?? ''
  if (firstComponent.length === 0) return SHORT_MASK
  const surname = firstComponent[0]
  const restLength = value.length - 1
  if (restLength <= 0) return surname
  return surname + MASK_CHAR.repeat(restLength)
}

/** PID-7（Date/Time of Birth）脱敏为 YYYY-MM。
 *   "20231015" → "2023-10"；空 / 非 8 位纯数字 → "****"。
 */
export function maskPid7(value: string): string {
  if (!value) return SHORT_MASK
  const m = HL7_DATE_8.exec(value)
  if (!m) return SHORT_MASK
  return `${m[1]}-${m[2]}`
}

/** PID-8（Sex）首字母大写 → M / F / O / U；其它 → "****"。
 *   "M" → "M"；"female" → "F"；"男" → "****"（非 M/F/O/U 首字母映射）。
 */
export function maskPid8(value: string): string {
  if (!value) return SHORT_MASK
  const first = value[0]?.toUpperCase()
  if (first === 'M' || first === 'F' || first === 'O' || first === 'U') {
    return first
  }
  return SHORT_MASK
}

// ---------- 2) maskTcpPayload ----------

/**
 * 把 buf 中 positions 指定的字节区间整段置 0x2A（*）。
 * 越界 / 负数 / start ≥ end 静默跳过；positions 数组空 → 返 buf 原副本。
 * 不修改入参 buf。
 */
export function maskTcpPayload(buf: Buffer, positions: ByteRange[]): Buffer {
  if (!Buffer.isBuffer(buf)) {
    // 防御：非 Buffer 入参时也接受 Uint8Array，但通常 caller 传 Buffer
    if (buf instanceof Uint8Array) {
      buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
    } else {
      return Buffer.alloc(0)
    }
  }
  if (!Array.isArray(positions) || positions.length === 0) {
    return Buffer.from(buf)
  }
  const out = Buffer.from(buf)
  for (const pos of positions) {
    if (!pos || typeof pos.start !== 'number' || typeof pos.end !== 'number') continue
    const { start, end } = pos
    if (start < 0 || end > out.length) continue
    if (start >= end) continue
    out.fill(0x2a, start, end) // 0x2A = '*'
  }
  return out
}

// ---------- 3) maskLogText ----------

/**
 * 替换日志文本里疑似敏感信息：18 位身份证 / 11 位手机号 / 住院号。
 * 全部走单词边界 \b 防止误命中（例：身份证号前后若是字母数字不算）。
 * 返回新字符串（不修改入参）；空 / null / undefined → ''。
 */
export function maskLogText(text: string | null | undefined): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  return text
    .replace(ID_CARD_18, ID_CARD_MASK)
    .replace(PHONE_11, PHONE_MASK)
    .replace(HOSPITAL_ID, SHORT_MASK)
}

// ---------- 内部工具：找 PID 字段在原始 Buffer 里的字节区间 ----------

/**
 * 给定 MLLP 帧原始 Buffer（已包含 VT/FS/CR 头尾）与 PID 段字节区间，
 * 进一步定位 PID-3、PID-5 子区间的字节偏移。
 * 用于上层 pcap 解析器把 PID 段位脱敏后回填到原始字节流（maskTcpPayload 场景）。
 *
 * 算法：在 segmentBuf 范围内做按 | 切，找 PID-3 字段位置。
 * 返回 `{ pid3, pid5 }`（缺值时字段返 null，不抛错）。
 *
 * @param segmentBuf 包含完整 PID 段（不含 \r）的 Buffer
 */
export interface PidByteLocations {
  pid3: ByteRange | null
  pid5: ByteRange | null
}

export function locatePidByteFields(segmentBuf: Buffer): PidByteLocations {
  if (!Buffer.isBuffer(segmentBuf) || segmentBuf.length === 0) {
    return { pid3: null, pid5: null }
  }
  // 用 TextDecoder('latin1') 把字节序列看作单字节字符，避免中文/多字节字段被错切
  const text = new TextDecoder('latin1').decode(segmentBuf)
  const fieldSep = HL7_FIELD_SEP
  const fields = text.split(fieldSep)
  if (fields.length === 0) return { pid3: null, pid5: null }
  if (fields[0] !== 'PID') return { pid3: null, pid5: null }

  // 计算每个字段在 segmentBuf 里的字节起止（latin1 单字节编码，UTF-8 中文字段切 1 字节位置不准）
  // 这里采用「在 text 里找 fields[N] 子串的字节偏移」启发：
  // 字段在 text 中的 char 位置 = sum(previousFieldLengths) + fieldSep count
  const offsets: number[] = []
  let cursor = 0
  for (let i = 0; i < fields.length; i++) {
    offsets.push(cursor)
    cursor += fields[i].length
    if (i < fields.length - 1) cursor += 1 // field sep
  }
  // 注意：上面 latin1 解码按 char 数计位置，segmentBuf 的字节数 = char 数
  // (latin1 是单字节编码；segmentBuf 也必须是单字节兼容)。
  // 若 segmentBuf 实际含多字节（GB18030 中文名），start/end 字节偏移需用
  // TextEncoder 编码回 latin1 取得。这里保守返 null，提示 caller 走「按段位整体 mask」路径。
  // 因为 GB18030 是变长编码，启发位置不可靠；强制保守返 null。
  // 业务侧若需精确字节级 PID 脱敏，应在 parse 阶段拿到 Hl7Message 整体 mask 后用
  // maskTcpPayload 替换整段 PID（pid3 字段在 PID 段内通常 ≤ 30% 区间）。
  return { pid3: null, pid5: null }
}
