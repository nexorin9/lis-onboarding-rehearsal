/**
 * 临时 fake LIS 网关（仅用于 Task 9 live curl 验收）。
 * 监听 127.0.0.1:<port>，收到 MLLP 帧后回一行 MSH+MSA|AA|ctrlId|OK 帧。
 * 用法：node scripts/fake-lis.js <port>
 */
import { createServer } from 'node:net'
import { Buffer } from 'node:buffer'

const port = Number(process.argv[2] ?? process.env.PORT ?? 2580)

const MLLP_START = 0x0b
const MLLP_END_FIRST = 0x1c
const MLLP_END_SECOND = 0x0d

function frame(body) {
  const b = Buffer.from(body, 'utf-8')
  return Buffer.concat([
    Buffer.from([MLLP_START]),
    b,
    Buffer.from([MLLP_END_FIRST, MLLP_END_SECOND])
  ])
}

function extractControlId(text) {
  const m = text.match(/MSH\|[^|]*(?:\|[^|]*){8}\|[^|]*\|([^|]*)\|/)
  // Fallback simple parser: split MSH by '|', index 9 is MSH-10
  const parts = text.split('|')
  if (parts.length >= 10) return parts[9]
  return 'unknown'
}

function mshAck(controlId) {
  const msh =
    'MSH|^~\\&|LIS_GATEWAY|LIS|ONBOARDING_REHEARSAL|REHEARSAL|' +
    '20261018101501||ACK|ACK-' +
    controlId +
    '|P|2.5'
  const msa = 'MSA|AA|' + controlId + '|OK'
  return msh + '\r' + msa + '\r'
}

const server = createServer((sock) => {
  let buf = Buffer.alloc(0)
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (true) {
      const startIdx = buf.indexOf(MLLP_START)
      if (startIdx < 0) {
        buf = Buffer.alloc(0)
        return
      }
      const endIdx = buf.indexOf(
        Buffer.from([MLLP_END_FIRST, MLLP_END_SECOND]),
        startIdx + 1
      )
      if (endIdx < 0) return
      const body = buf.subarray(startIdx + 1, endIdx).toString('utf-8')
      const controlId = extractControlId(body) || 'unknown'
      console.log('[fake-lis] recv MLLP, controlId=' + controlId)
      sock.write(frame(mshAck(controlId)))
      buf = buf.subarray(endIdx + 2)
    }
  })
  sock.on('error', () => {})
})

server.listen(port, '127.0.0.1', () => {
  console.log('[fake-lis] listening on 127.0.0.1:' + port)
})
