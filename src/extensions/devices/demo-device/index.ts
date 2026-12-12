/**
 * demo-device 扩展 — 占位一台演示仪器，供 onboarding 流程走通。
 *
 * 信息科拿不到真仪器时可先在「登记」步选 demo-device 推完 6 步；
 * vendor=demo-vendor / targetLis=demo-lis 是固定值，避免污染真厂商字典。
 * expectedAckMs=200 — 真实仪器普遍 100-500ms 之间，演示用偏乐观值。
 */

import type { DeviceExtension } from '../../registry.js'

interface InternalDemoDeviceExtension extends DeviceExtension {
  readonly id: 'demo-device'
}

const id = 'demo-device' as const

function getMeta(): ReturnType<DeviceExtension['getMeta']> {
  return {
    deviceId: id,
    vendor: 'demo-vendor',
    targetLis: 'demo-lis',
    expectedAckMs: 200
  }
}

export const deviceExtension: InternalDemoDeviceExtension = {
  kind: 'device',
  id,
  getMeta
}
