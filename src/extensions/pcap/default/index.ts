/**
 * Default pcap 扩展 — 按 OS 分发 tcpdump / tshark 命令。
 *
 * 触发场景：信息科在「抓包」步进入时，pcap 扩展把一段可拷贝的命令
 * 推到客户端，工程师在仪器所在网段的笔记本上执行、抓到 MLLP 帧后
 * 上传回工作台。
 *
 * 选 tcpdump 的原因：Linux/macOS 默认随系统安装，命令短；Windows
 * 上多数用户装了 Wireshark 的 tshark.exe，命令也短。
 */

import type { PcapExtension } from '../registry.js'

/** 内部接口 — 与 registry 互不可见。 */
interface InternalPcapExtension extends PcapExtension {
  readonly id: 'default-pcap'
}

const id = 'default-pcap' as const

const SCRIPTS: Record<'linux' | 'darwin' | 'win32', (deviceId: string) => string> = {
  linux: (deviceId: string) =>
    `sudo tcpdump -i any -nn -s 0 -w ${deviceId}.pcap 'tcp port 2575'`,
  darwin: (deviceId: string) =>
    `sudo tcpdump -i any -nn -s 0 -w ${deviceId}.pcap 'tcp port 2575'`,
  win32: (deviceId: string) =>
    `"C:\\\\Program Files\\\\Wireshark\\\\tshark.exe" -i 1 -w ${deviceId}.pcap -f "tcp port 2575"`
}

function getCaptureScript(
  deviceId: string,
  os: 'linux' | 'darwin' | 'win32' = 'linux'
): string {
  if (!deviceId || typeof deviceId !== 'string') {
    throw new TypeError('pcap.default.getCaptureScript: deviceId must be non-empty string')
  }
  const factory = SCRIPTS[os]
  if (!factory) {
    throw new Error(
      `pcap.default.getCaptureScript: unsupported os=${String(os)} (use linux|darwin|win32)`
    )
  }
  return factory(deviceId)
}

export const pcapExtension: InternalPcapExtension = {
  kind: 'pcap',
  id,
  getCaptureScript
}
