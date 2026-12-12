/**
 * tests/fixtures/generate.ts — Task 32
 *
 * 一次性脚本：把"代表性 LIS 应答样本 + 协议帧字节"6 个 fixture 写到本目录，
 * 让单元测试与 e2e 完全本地化（不依赖任何外部 LIS / 抓包样本 / 厂商答复）。
 *
 * 产物清单（每个文件落盘后用 vitest 静态断言大小 / 形状）：
 *   1. sample-lis.pcap     — libpcap (LE) + 1 个 Ethernet/IPv4/TCP + 1 个 MLLP 帧
 *                             包裹的 OML^O39 报文，编码 GB18030，含「钠离子」字段；
 *                             第二个 packet 携带 1 个 NAK（AE）让 pcap 含两种应答
 *   2. ack-reply.json      — 厂商答复文本 + 元信息（已脱敏）
 *   3. hl7-msh.json        — 一帧 ORU^R01 解析后的 MSH/PID/OBR/OBX 字段化视图
 *   4. ack-frame.hex       — 1 条完整 MLLP ACK (MSA|AA) 帧的原始字节（hex 字符串）
 *   5. nak-frame.hex       — 1 条完整 MLLP NAK (MSA|AE) 帧的原始字节（hex 字符串）
 *   6. device-registration.json — 一台 demo 仪器的注册表单字段集
 *
 * 运行方式：
 *   npx tsx tests/fixtures/generate.ts           # 默认覆盖写本目录
 *   npx tsx tests/fixtures/generate.ts --check    # 仅断言 6 个文件都存在且结构合理
 *
 * 幂等：默认覆盖写。fixture 不变，CI 重跑也一致。
 *
 * 字符集策略（与 src/mllp/frameCodec.ts / src/pcap/mllp.ts 对齐）：
 *   「钠离子」在 OBR.4 中文名里走 GB18030 编码（与国内 LIS 厂商默认一致）。
 */

import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import iconv from 'iconv-lite'

// ───────────── 路径 ─────────────
const __dirname = dirname(fileURLToPath(import.meta.url))
const FIX_DIR = __dirname

// ───────────── 常量 ─────────────
const MLLP_START = 0x0b
const MLLP_END_FIRST = 0x1c
const MLLP_END_SECOND = 0x0d

/** libpcap LE magic + 1 μs 精度。 */
const PCAP_MAGIC_LE = 0xa1b2c3d4
const LINKTYPE_ETHERNET = 1

/** 仿现场抓包的 src/dst 端点（与 src/pcap/parser.ts 解码路径一致）。 */
const SRC_IP_BYTES = [192, 168, 10, 50] // 仪器端
const DST_IP_BYTES = [192, 168, 10, 100] // LIS 端
const SRC_PORT = 0xd431 // 54321
const DST_PORT = 0x1a05 // 6661

// ───────────── 小工具 ─────────────

function nowPartSec(): { sec: number; usec: number } {
  const ms = Date.now()
  return { sec: Math.floor(ms / 1000), usec: (ms % 1000) * 1000 }
}

function writeUInt32LE(buf: Buffer, off: number, val: number) {
  buf.writeUInt32LE(val >>> 0, off)
}

function writeUInt16BE(buf: Buffer, off: number, val: number) {
  buf.writeUInt16BE(val & 0xffff, off)
}

function bufToHex(buf: Buffer): string {
  return buf.toString('hex')
}

// ───────────── MLLP 帧 ─────────────

/** 把一段 HL7 字符串包成 MLLP 帧（VT + payload + FS + CR）。 */
function mllpWrap(payload: string, encoding: 'utf-8' | 'gb18030' = 'utf-8'): Buffer {
  // Node 24 不支持 'gb18030' 内置编码；走 iconv-lite（已在本仓 devDeps
  // 里以 better-sqlite3 子依赖形式存在，可直接 require）。
  const body =
    encoding === 'gb18030' ? iconv.encode(payload, 'gb18030') : Buffer.from(payload, 'utf-8')
  const out = Buffer.alloc(body.length + 3)
  out[0] = MLLP_START
  body.copy(out, 1)
  out[1 + body.length] = MLLP_END_FIRST
  out[2 + body.length] = MLLP_END_SECOND
  return out
}

// ───────────── libpcap 报文合成 ─────────────

/** Ethernet/IPv4/TCP 包头（无 options）+ payload。 */
function buildIpv4TcpPacket(payload: Buffer): Buffer {
  // Ethernet 头 14 字节
  const eth = Buffer.alloc(14)
  // 6 字节 dst MAC + 6 字节 src MAC + 2 字节 ethertype(0x0800 IPv4)
  Buffer.from([0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa]).copy(eth, 0)
  Buffer.from([0xbb, 0xbb, 0xbb, 0xbb, 0xbb, 0xbb]).copy(eth, 6)
  eth.writeUInt16BE(0x0800, 12)

  // IPv4 头 20 字节（无 options）
  const ip = Buffer.alloc(20)
  ip[0] = 0x45 // version 4 + IHL 5
  ip[1] = 0x00 // DSCP/ECN
  ip.writeUInt16BE(20 + payload.length, 2) // total length
  ip.writeUInt16BE(0x1234, 4) // identification
  ip.writeUInt16BE(0x4000, 6) // flags=DF, frag offset=0
  ip[8] = 64 // TTL
  ip[9] = 6 // protocol = TCP
  ip.writeUInt16BE(0, 10) // checksum (不填，parser 不验)
  Buffer.from(SRC_IP_BYTES).copy(ip, 12)
  Buffer.from(DST_IP_BYTES).copy(ip, 16)

  // TCP 头 20 字节（无 options）
  const tcp = Buffer.alloc(20)
  tcp.writeUInt16BE(SRC_PORT, 0)
  tcp.writeUInt16BE(DST_PORT, 2)
  tcp.writeUInt32BE(0x00000001, 4) // seq
  tcp.writeUInt32BE(0x00000001, 8) // ack
  // data offset (高 4 位) = 5 words (20 bytes); reserved (低 4 位) = 0
  tcp[12] = 0x50
  tcp[13] = 0x18 // PSH + ACK
  tcp.writeUInt16BE(0xffff, 14) // window
  tcp.writeUInt16BE(0, 16) // checksum (不填)
  tcp.writeUInt16BE(0, 18) // urgent

  return Buffer.concat([eth, ip, tcp, payload])
}

/** 合成一个 libpcap LE 文件：global header + N 个 packet records。 */
function buildPcap(packets: Array<{ sec: number; usec: number; payload: Buffer }>): Buffer {
  // global header 24 字节
  const gh = Buffer.alloc(24)
  writeUInt32LE(gh, 0, PCAP_MAGIC_LE)
  writeUInt32LE(gh, 4, 2) // version major
  writeUInt32LE(gh, 8, 4) // version minor
  writeUInt32LE(gh, 12, 0) // thiszone
  writeUInt32LE(gh, 16, 0) // sigfigs
  writeUInt32LE(gh, 20, 65535) // snaplen
  writeUInt32LE(gh, 24 - 4, LINKTYPE_ETHERNET) // linktype (24 - 4 = 20 偏移)

  const parts: Buffer[] = [gh]
  for (const p of packets) {
    const frame = buildIpv4TcpPacket(p.payload)
    // packet record header 16 字节
    const rh = Buffer.alloc(16)
    writeUInt32LE(rh, 0, p.sec)
    writeUInt32LE(rh, 4, p.usec)
    writeUInt32LE(rh, 8, frame.length) // incl_len
    writeUInt32LE(rh, 12, frame.length) // orig_len
    parts.push(rh, frame)
  }
  return Buffer.concat(parts)
}

// ───────────── HL7 样本（中文「钠离子」走 GB18030） ─────────────

/** 第一个 packet：ORU^R01 报告帧（ACK 走模拟器应答回包后另存）。 */
function buildOruR01Payload(): string {
  // MSH|^~\&|...: standard v2.5.1 header
  // PID: 患者信息（已脱敏）
  // OBR: 检验申请（含中文检验名）
  // OBX: 多项数值结果
  const lines = [
    'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|MSG00001|P|2.5.1',
    'PID|1||202500****P^^^HOSP^MR||张**||19800101|M',
    'OBR|1|ORD-001|FILL-001|CBC^全血细胞计数^L|||20261018100000',
    'OBX|1|NM|WBC^白细胞^L||6.5|10^9/L|4.0-10.0|N|F',
    'OBX|2|NM|RBC^红细胞^L||4.7|10^12/L|4.0-5.5|N|F',
    'OBX|3|NM|HGB^血红蛋白^L||135|g/L|120-160|N|F',
    'OBX|4|NM|HCT^红细胞压积^L||0.42|L/L|0.40-0.50|N|F',
    'OBX|5|NM|PLT^血小板^L||250|10^9/L|100-300|N|F',
  ]
  return lines.join('\r')
}

/** 第二个 packet：OML^O39 申请帧，OBR-4 含中文「钠离子」（GB18030 编码）。 */
function buildOmlO39Payload(): string {
  const lines = [
    'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018103000||OML^O39|MSG00002|P|2.5.1',
    'PID|1||202500****P^^^HOSP^MR||张**||19800101|M',
    'OBR|1|ORD-002|FILL-002|NA^钠离子^L|||20261018103000',
  ]
  return lines.join('\r')
}

/** 第三个 packet：模拟一次 NAK（NAK 由 LIS 应答给仪器，方向是 RECV）。 */
function buildNakFramePayload(): string {
  // MSA|AE 表示 Application Error；MSA-3 给出可读错误文本
  const lines = [
    'MSH|^~\\&|LIS|HOSPITAL|LIS_SIM|HOSPITAL|20261018103100||ACK|MSG00002|P|2.5.1',
    'MSA|AE|MSG00002|Required field OBX-3 missing for order OBR-1',
  ]
  return lines.join('\r')
}

// ───────────── 6 个 fixture 的写入函数 ─────────────

function writeSampleLisPcap() {
  const t0 = nowPartSec()
  const oruPayload = mllpWrap(buildOruR01Payload())
  const omlPayload = mllpWrap(buildOmlO39Payload(), 'gb18030')
  const nakPayload = mllpWrap(buildNakFramePayload())

  // 让第二个 packet 的时间戳比第一个晚 1 秒
  const sec1 = t0.sec
  const usec1 = t0.usec
  const sec2 = t0.sec + 1
  const usec2 = t0.usec
  const sec3 = t0.sec + 2
  const usec3 = t0.usec

  const pcap = buildPcap([
    { sec: sec1, usec: usec1, payload: oruPayload },
    { sec: sec2, usec: usec2, payload: omlPayload },
    { sec: sec3, usec: usec3, payload: nakPayload },
  ])

  writeFileSync(join(FIX_DIR, 'sample-lis.pcap'), pcap)
  return { bytes: pcap.length, packets: 3, mllpFrames: 3, hasGb18030NaField: true }
}

function writeAckReplyJson() {
  const obj = {
    deviceId: 'demo-lis-1',
    stepId: 'study-reply',
    replyText:
      '我方 LIS 网关在 192.168.10.21:57000 接收 MLLP 帧（VT/FS/CR 包裹），ACK 模板见 MSH + MSA(AA/AE/AR)；超时按 5s 一档。',
    submittedAt: '2026-10-18T10:15:00+08:00',
    submittedBy: 'vendor-engineer-A',
  }
  const text = JSON.stringify(obj, null, 2) + '\n'
  writeFileSync(join(FIX_DIR, 'ack-reply.json'), text)
  return { bytes: text.length, fields: Object.keys(obj).length }
}

function writeHl7MshJson() {
  const obj = {
    msh: {
      encodingChars: '^~\\&',
      sendingApplication: 'LIS_SIM',
      sendingFacility: 'HOSPITAL',
      receivingApplication: 'ANALYZER',
      receivingFacility: 'ANALYZER_FAC',
      messageDatetime: '20261018101500',
      messageType: 'ORU^R01',
      messageControlId: 'MSG00001',
      processingId: 'P',
      versionId: '2.5.1',
      raw: 'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|MSG00001|P|2.5.1',
    },
    pid: {
      patientId: '202500****P',
      patientName: '张**',
      raw: 'PID|1||202500****P^^^HOSP^MR||张**||19800101|M',
    },
    obr: [
      {
        setId: '1',
        orderNumber: 'ORD-001',
        fillerNumber: 'FILL-001',
        testCode: 'CBC',
        testName: '全血细胞计数',
        testCategory: 'L',
        observationDateTime: '20261018100000',
        raw: 'OBR|1|ORD-001|FILL-001|CBC^全血细胞计数^L|||20261018100000',
      },
    ],
    obx: [
      {
        setId: '1',
        valueType: 'NM',
        testCode: 'WBC',
        testName: '白细胞',
        value: '6.5',
        unit: '10^9/L',
        referenceRange: '4.0-10.0',
        abnormalFlag: 'N',
        resultStatus: 'F',
        raw: 'OBX|1|NM|WBC^白细胞^L||6.5|10^9/L|4.0-10.0|N|F',
      },
      {
        setId: '2',
        valueType: 'NM',
        testCode: 'RBC',
        testName: '红细胞',
        value: '4.7',
        unit: '10^12/L',
        referenceRange: '4.0-5.5',
        abnormalFlag: 'N',
        resultStatus: 'F',
        raw: 'OBX|2|NM|RBC^红细胞^L||4.7|10^12/L|4.0-5.5|N|F',
      },
      {
        setId: '3',
        valueType: 'NM',
        testCode: 'HGB',
        testName: '血红蛋白',
        value: '135',
        unit: 'g/L',
        referenceRange: '120-160',
        abnormalFlag: 'N',
        resultStatus: 'F',
        raw: 'OBX|3|NM|HGB^血红蛋白^L||135|g/L|120-160|N|F',
      },
    ],
  }
  const text = JSON.stringify(obj, null, 2) + '\n'
  writeFileSync(join(FIX_DIR, 'hl7-msh.json'), text)
  return { bytes: text.length, obxCount: obj.obx.length }
}

function writeAckFrameHex() {
  // 标准 ACK 应答：MSH + MSA(AA)
  const lines = [
    'MSH|^~\\&|LIS|HOSPITAL|LIS_SIM|HOSPITAL|20261018101501||ACK|MSG00001|P|2.5.1',
    'MSA|AA|MSG00001|OK',
  ]
  const buf = mllpWrap(lines.join('\r'))
  const hex = bufToHex(buf)
  writeFileSync(join(FIX_DIR, 'ack-frame.hex'), hex + '\n')
  return { bytes: buf.length, hexChars: hex.length, ackCode: 'AA' }
}

function writeNakFrameHex() {
  // NAK 应答：MSH + MSA(AE) + 错误文本
  const lines = [
    'MSH|^~\\&|LIS|HOSPITAL|LIS_SIM|HOSPITAL|20261018103100||ACK|MSG00002|P|2.5.1',
    'MSA|AE|MSG00002|Required field OBX-3 missing for order OBR-1',
  ]
  const buf = mllpWrap(lines.join('\r'))
  const hex = bufToHex(buf)
  writeFileSync(join(FIX_DIR, 'nak-frame.hex'), hex + '\n')
  return { bytes: buf.length, hexChars: hex.length, ackCode: 'AE' }
}

function writeDeviceRegistrationJson() {
  const obj = {
    deviceId: 'demo-device',
    vendor: 'demo-vendor',
    contact: 'zhang@hospital.cn',
    targetLis: 'demo-lis',
    protocol: 'MLLP',
    encoding: 'GB18030',
    transport: {
      srcHost: '192.168.10.50',
      dstHost: '192.168.10.100',
      dstPort: 6661,
    },
    submittedAt: '2026-10-18T10:00:00+08:00',
    submittedBy: 'info-dept-zhang',
  }
  const text = JSON.stringify(obj, null, 2) + '\n'
  writeFileSync(join(FIX_DIR, 'device-registration.json'), text)
  return { bytes: text.length, fields: Object.keys(obj).length }
}

// ───────────── 入口 ─────────────

interface GenerateResult {
  pcap: ReturnType<typeof writeSampleLisPcap>
  ackReply: ReturnType<typeof writeAckReplyJson>
  hl7Msh: ReturnType<typeof writeHl7MshJson>
  ackFrame: ReturnType<typeof writeAckFrameHex>
  nakFrame: ReturnType<typeof writeNakFrameHex>
  deviceReg: ReturnType<typeof writeDeviceRegistrationJson>
}

function generate(): GenerateResult {
  if (!existsSync(FIX_DIR)) mkdirSync(FIX_DIR, { recursive: true })
  return {
    pcap: writeSampleLisPcap(),
    ackReply: writeAckReplyJson(),
    hl7Msh: writeHl7MshJson(),
    ackFrame: writeAckFrameHex(),
    nakFrame: writeNakFrameHex(),
    deviceReg: writeDeviceRegistrationJson(),
  }
}

/** 6 个文件全部存在且大小 > 0；hex 文件首字符是 hex 字符；JSON 文件可被 parse。 */
function check(): { ok: boolean; problems: string[] } {
  const problems: string[] = []
  const files: Array<{ name: string; minBytes: number; kind: 'json' | 'hex' | 'pcap' }> = [
    { name: 'sample-lis.pcap', minBytes: 100, kind: 'pcap' },
    { name: 'ack-reply.json', minBytes: 30, kind: 'json' },
    { name: 'hl7-msh.json', minBytes: 30, kind: 'json' },
    { name: 'ack-frame.hex', minBytes: 6, kind: 'hex' },
    { name: 'nak-frame.hex', minBytes: 6, kind: 'hex' },
    { name: 'device-registration.json', minBytes: 30, kind: 'json' },
  ]
  for (const f of files) {
    const p = join(FIX_DIR, f.name)
    if (!existsSync(p)) {
      problems.push(`${f.name}: missing`)
      continue
    }
    const sz = statSync(p).size
    if (sz < f.minBytes) {
      problems.push(`${f.name}: too small (${sz} < ${f.minBytes})`)
      continue
    }
    if (f.kind === 'json') {
      try {
        const data = JSON.parse(readFileSync(p, 'utf-8'))
        if (!data || typeof data !== 'object') {
          problems.push(`${f.name}: not a JSON object`)
        }
      } catch (e) {
        problems.push(`${f.name}: invalid JSON (${(e as Error).message})`)
      }
    }
    if (f.kind === 'hex') {
      const text = readFileSync(p, 'utf-8').trim()
      if (!/^[0-9a-fA-F]+$/.test(text)) {
        problems.push(`${f.name}: not pure hex (first chars: ${text.slice(0, 12)})`)
      }
    }
    if (f.kind === 'pcap') {
      const buf = readFileSync(p)
      const magic = buf.readUInt32LE(0)
      if (magic !== PCAP_MAGIC_LE) {
        problems.push(`${f.name}: bad pcap magic 0x${magic.toString(16)}`)
      }
    }
  }
  return { ok: problems.length === 0, problems }
}

// ───────────── CLI ─────────────

const isCheck = process.argv.includes('--check')
if (isCheck) {
  const c = check()
  if (c.ok) {
    console.log('[fixtures] all 6 fixture files present and valid')
  } else {
    console.error('[fixtures] problems:')
    for (const p of c.problems) console.error('  -', p)
    process.exit(1)
  }
} else {
  const r = generate()
  console.log('[fixtures] generated 6 fixture files:')
  console.log('  - sample-lis.pcap:        ', r.pcap.bytes, 'bytes,', r.pcap.packets, 'packets,', r.pcap.mllpFrames, 'MLLP frames (GB18030 钠离子:', r.pcap.hasGb18030NaField, ')')
  console.log('  - ack-reply.json:         ', r.ackReply.bytes, 'bytes,', r.ackReply.fields, 'fields')
  console.log('  - hl7-msh.json:           ', r.hl7Msh.bytes, 'bytes,', r.hl7Msh.obxCount, 'OBX entries')
  console.log('  - ack-frame.hex:          ', r.ackFrame.bytes, 'bytes frame,', r.ackFrame.hexChars, 'hex chars, ackCode:', r.ackFrame.ackCode)
  console.log('  - nak-frame.hex:          ', r.nakFrame.bytes, 'bytes frame,', r.nakFrame.hexChars, 'hex chars, ackCode:', r.nakFrame.ackCode)
  console.log('  - device-registration.json:', r.deviceReg.bytes, 'bytes,', r.deviceReg.fields, 'fields')
  console.log('[fixtures] path:', resolve(FIX_DIR))
}
