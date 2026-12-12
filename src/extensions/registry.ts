/**
 * 扩展注册表（OHIF Cornerstone 风格的 Singleton Registry）。
 *
 * 设计取向：进程内单例；按 `kind`（pcap / simulator / device…）+ `id`（具体扩展实例）
 * 两级索引。`load(kind, id)` 找不到时**回退**到 `default`，找不到 default 才抛错 —
 * 与 Cornerstone `getExtension` 的降级语义一致。
 *
 * 工厂签名：
 *   - pcap 工厂     → () => PcapExtension
 *   - simulator 工厂 → (env: EnvVars) => SimulatorFactory
 *   - device 工厂    → () => DeviceExtension
 *
 * 单例 + 显式 reset：测试可经 `_resetRegistryForTest()` 清空；server 启动时
 * `autoRegisterDefaults()` 一次性写入三个 default。
 */

/** 通用环境变量形状（与 src/server/config.ts 对齐；本文件不强依赖）。 */
export interface EnvVars {
  LIS_HOST?: string
  LIS_PORT?: number
  LIS_MLLP_TIMEOUT_MS?: number
  LIS_SIMULATOR_ENABLED?: boolean
  [key: string]: unknown
}

/** pcap 扩展能力：根据设备 + OS 产生抓包命令字符串。 */
export interface PcapExtension {
  readonly kind: 'pcap'
  readonly id: string
  getCaptureScript(
    deviceId: string,
    os?: 'linux' | 'darwin' | 'win32'
  ): string
}

import type { Simulator as MllpSimulator } from '../../mllp/simulator.js'

/** simulator 扩展能力：根据 env 创建 MLLP 模拟器实例。 */
export interface SimulatorFactory {
  readonly kind: 'simulator'
  readonly id: string
  /**
   * 工厂入口：根据 env + deviceId 返回一个**真实**的 Simulator 实例
   * （src/mllp/simulator.ts），不是占位摘要对象。
   * 调用方拿到实例后可直接 `start()` / `sendOnce()` / `stop()`。
   */
  createMllpClient(env: EnvVars, deviceId?: string): MllpSimulator
}

export type MllpClientFactory = SimulatorFactory['createMllpClient']

/** device 扩展能力：返回设备元数据（vendor / targetLis / expectedAckMs）。 */
export interface DeviceExtension {
  readonly kind: 'device'
  readonly id: string
  getMeta(): {
    deviceId: string
    vendor: string
    targetLis: string
    expectedAckMs: number
  }
}

/** 工厂类型 — register(id, factory) 的入参。 */
export type PcapFactory = () => PcapExtension
export type SimulatorFactoryFactory = () => SimulatorFactory
export type DeviceFactory = () => DeviceExtension

export type ExtensionFactory = PcapFactory | SimulatorFactoryFactory | DeviceFactory

export type ExtensionKind = 'pcap' | 'simulator' | 'device'

export type Extension = PcapExtension | SimulatorFactory | MllpSimulator | DeviceExtension

/** 单例内部状态。 */
interface RegistryState {
  byKind: Map<ExtensionKind, Map<string, ExtensionFactory>>
  /** 每个 kind 的 default id（找不到时回退）。 */
  defaultIds: Map<ExtensionKind, string>
  /** 已加载过的 kind 列表（auto-register 防御重复注册用）。 */
  bootstrapped: Set<ExtensionKind>
}

let _state: RegistryState | null = null

function getState(): RegistryState {
  if (!_state) {
    _state = {
      byKind: new Map(),
      defaultIds: new Map(),
      bootstrapped: new Set()
    }
  }
  return _state
}

/**
 * 注册扩展工厂。
 *
 * - 同 `kind` 同 `id` 重复注册：后者覆盖前者并 `console.warn` 提示（不抛错，
 *   便于 dev/热重载）。
 * - 同 `kind` 但 id 缺失：作为 default 注册。
 */
export function register(
  kind: ExtensionKind,
  id: string | null,
  factory: ExtensionFactory
): void {
  if (!kind) throw new TypeError('register: kind is required')
  if (typeof factory !== 'function') {
    throw new TypeError('register: factory must be a function')
  }
  const state = getState()
  let bucket = state.byKind.get(kind)
  if (!bucket) {
    bucket = new Map()
    state.byKind.set(kind, bucket)
  }
  // id=null 视为「以实例自身的 id 注册为 default」：调一次 factory 拿到实例 id。
  const effectiveId = id ?? factory().id
  if (bucket.has(effectiveId)) {
    // eslint-disable-next-line no-console
    console.warn(
      `[extensions] overriding existing ${kind} extension id=${effectiveId}`
    )
  }
  bucket.set(effectiveId, factory)
  if (id === null) {
    state.defaultIds.set(kind, effectiveId)
  } else if (!state.defaultIds.has(kind)) {
    state.defaultIds.set(kind, effectiveId)
  }
}

/**
 * 加载扩展实例。先按 id 查；找不到回退到 default；都没有抛错。
 *
 * `deviceId` 仅在 device 类型的扩展下用于决定 id（rule: 把 deviceId 视作
 * 已注册设备扩展的 id；若未注册则回退到 default）。
 */
export function load(
  kind: ExtensionKind,
  id: string | null,
  context?: { deviceId?: string; env?: EnvVars }
): Extension {
  const state = getState()
  const bucket = state.byKind.get(kind)
  if (!bucket || bucket.size === 0) {
    throw new Error(`[extensions] no factories registered for kind=${kind}`)
  }
  const targetId = resolveId(kind, id, context)
  const factory = bucket.get(targetId) ?? bucket.get(state.defaultIds.get(kind) ?? '')
  if (!factory) {
    const fallback = state.defaultIds.get(kind) ?? '<none>'
    throw new Error(
      `[extensions] no factory for kind=${kind} id=${targetId} (default=${fallback})`
    )
  }
  if (kind === 'simulator') {
    const env = context?.env ?? {}
    const factoryInstance = factory() as SimulatorFactory
    return factoryInstance.createMllpClient(env, context?.deviceId)
  }
  return factory()
}

/** 决定实际查的 id：device 优先用 context.deviceId，simulator 默认 'default'。 */
function resolveId(
  kind: ExtensionKind,
  id: string | null,
  context?: { deviceId?: string }
): string {
  if (kind === 'device' && context?.deviceId) {
    return context.deviceId
  }
  if (id) return id
  return 'default'
}

/** 测试 / 启动时清空所有已注册扩展。 */
export function _resetRegistryForTest(): void {
  _state = null
}

/** 列出某 kind 下已注册的所有 id（调试 / 自检用）。 */
export function listIds(kind: ExtensionKind): string[] {
  const state = getState()
  const bucket = state.byKind.get(kind)
  if (!bucket) return []
  return [...bucket.keys()]
}

/** 取某 kind 的 default id（未注册则 null）。 */
export function getDefaultId(kind: ExtensionKind): string | null {
  const state = getState()
  return state.defaultIds.get(kind) ?? null
}

/**
 * 启动时一次性注册三个 default 扩展。
 * - pcap     : `default/pcapExtension`  → `src/extensions/pcap/default/index.ts`
 * - simulator: `default/simulatorExtension` → `src/extensions/simulator/default/index.ts`
 * - device   : `demo-device/deviceExtension` → `src/extensions/devices/demo-device/index.ts`
 *
 * 用动态 import 避免循环引用（registry ↔ extensions）。
 */
export async function autoRegisterDefaults(): Promise<void> {
  const state = getState()
  if (state.bootstrapped.has('pcap')) return
  state.bootstrapped.add('pcap')

  const [{ pcapExtension }, { simulatorExtension }, { deviceExtension }] =
    await Promise.all([
      import('./pcap/default/index.js'),
      import('./simulator/default/index.js'),
      import('./devices/demo-device/index.js')
    ])

  register('pcap', null, () => pcapExtension)
  register('simulator', null, () => simulatorExtension)
  register('device', null, () => deviceExtension)
}
