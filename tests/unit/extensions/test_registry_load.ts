/**
 * 扩展注册表测试：
 *  1. register/load 基本路径
 *  2. 按 deviceId 解析 device 扩展
 *  3. fallback default（id 找不到时回退）
 *  4. 同一 id 重复注册 → 后者覆盖 + warn
 *  5. autoRegisterDefaults 一次性注册 pcap/simulator/device 三个 default
 *  6. pcapExtension / simulatorExtension / deviceExtension 自能力
 *     - pcap: linux/darwin/win32 三种 OS 都返回有效命令
 *     - simulator: env 摘要正确解析（host / port / enabled / timeout）
 *     - device: getMeta 字段齐全
 *  7. _resetRegistryForTest 后重新注册可工作
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  _resetRegistryForTest,
  autoRegisterDefaults,
  getDefaultId,
  listIds,
  load,
  register,
  type DeviceExtension,
  type EnvVars,
  type PcapExtension,
  type SimulatorFactory
} from '@/extensions/registry.ts'
import { pcapExtension } from '@/extensions/pcap/default/index.ts'
import { simulatorExtension } from '@/extensions/simulator/default/index.ts'
import { deviceExtension } from '@/extensions/devices/demo-device/index.ts'

beforeEach(() => {
  _resetRegistryForTest()
})

afterEach(() => {
  _resetRegistryForTest()
})

describe('extensions/registry — register/load 基本路径', () => {
  it('register 一个 pcap 工厂后 load 能拿到实例', () => {
    const fake: PcapExtension = {
      kind: 'pcap',
      id: 'fake-pcap',
      getCaptureScript: (deviceId) => `FAKE ${deviceId}`
    }
    register('pcap', 'fake-pcap', () => fake)
    const got = load('pcap', 'fake-pcap')
    expect(got.kind).toBe('pcap')
    if (got.kind === 'pcap') {
      expect(got.getCaptureScript('abc')).toBe('FAKE abc')
    }
  })

  it('register 时 id=null 视为 default；后续 load(null) 命中 default', () => {
    const def: PcapExtension = {
      kind: 'pcap',
      id: 'default',
      getCaptureScript: (deviceId) => `DEFAULT ${deviceId}`
    }
    register('pcap', null, () => def)
    const got = load('pcap', null)
    expect(got.id).toBe('default')
  })

  it('load 抛错：未注册任何工厂时', () => {
    expect(() => load('simulator', 'missing')).toThrowError(
      /no factories registered for kind=simulator/
    )
  })

  it('load 抛错：未注册任何工厂时，device 类型同样抛错', () => {
    expect(() => load('device', null, { deviceId: 'x' })).toThrowError(
      /no factories registered for kind=device/
    )
  })
})

describe('extensions/registry — device 扩展按 deviceId 解析', () => {
  it('device 扩展按 context.deviceId 找到对应工厂', () => {
    const devA: DeviceExtension = {
      kind: 'device',
      id: 'dev-a',
      getMeta: () => ({
        deviceId: 'dev-a',
        vendor: 'vendor-a',
        targetLis: 'lis-a',
        expectedAckMs: 100
      })
    }
    register('device', 'dev-a', () => devA)
    const got = load('device', null, { deviceId: 'dev-a' })
    expect(got.id).toBe('dev-a')
    if (got.kind === 'device') {
      const meta = got.getMeta()
      expect(meta.vendor).toBe('vendor-a')
      expect(meta.expectedAckMs).toBe(100)
    }
  })

  it('deviceId 未注册时回退到 default device 扩展', () => {
    register('device', null, () => deviceExtension)
    const got = load('device', null, { deviceId: 'unknown-device' })
    expect(got.id).toBe('demo-device')
    if (got.kind === 'device') {
      const meta = got.getMeta()
      expect(meta.vendor).toBe('demo-vendor')
    }
  })
})

describe('extensions/registry — fallback 行为', () => {
  it('id 找不到时回退到 default', () => {
    const def: SimulatorFactory = {
      kind: 'simulator',
      id: 'default',
      createMllpClient: () => ({
        id: 'default',
        host: 'h',
        port: 1,
        enabled: false
      })
    }
    register('simulator', null, () => def)
    const got = load('simulator', 'unregistered-id')
    expect(got.id).toBe('default')
  })

  it('回退后 factory() 被调用（每次 load 返回新实例）', () => {
    // id=null 时 register 会调一次 factory 拿到实例 id，所以 spy 在 register 之后
    // 已经为 1。后续两次 load（id 不存在 → 回退到 default）各调一次，累加到 3。
    const factory = vi.fn(() => pcapExtension)
    register('pcap', null, factory)
    expect(factory).toHaveBeenCalledTimes(1)
    load('pcap', 'does-not-exist')
    expect(factory).toHaveBeenCalledTimes(2)
    load('pcap', 'still-not-exist')
    expect(factory).toHaveBeenCalledTimes(3)
  })
})

describe('extensions/registry — 重复注册', () => {
  it('同 kind 同 id 重复注册 → 后者覆盖 + console.warn', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first: PcapExtension = {
      kind: 'pcap',
      id: 'x',
      getCaptureScript: () => 'FIRST'
    }
    const second: PcapExtension = {
      kind: 'pcap',
      id: 'x',
      getCaptureScript: () => 'SECOND'
    }
    register('pcap', 'x', () => first)
    register('pcap', 'x', () => second)
    expect(warnSpy).toHaveBeenCalled()
    const got = load('pcap', 'x')
    if (got.kind === 'pcap') {
      expect(got.getCaptureScript('d')).toBe('SECOND')
    }
    warnSpy.mockRestore()
  })
})

describe('extensions/registry — autoRegisterDefaults', () => {
  it('autoRegisterDefaults 一次注册 pcap/simulator/device 三个 default', async () => {
    await autoRegisterDefaults()
    expect(getDefaultId('pcap')).toBe('default-pcap')
    expect(getDefaultId('simulator')).toBe('default-simulator')
    expect(getDefaultId('device')).toBe('demo-device')
    expect(listIds('pcap')).toContain('default-pcap')
    expect(listIds('simulator')).toContain('default-simulator')
    expect(listIds('device')).toContain('demo-device')
  })

  it('autoRegisterDefaults 第二次调用幂等（bootstrapped 守护）', async () => {
    await autoRegisterDefaults()
    await autoRegisterDefaults()
    expect(listIds('pcap')).toEqual(['default-pcap'])
    expect(listIds('simulator')).toEqual(['default-simulator'])
    expect(listIds('device')).toEqual(['demo-device'])
  })
})

describe('extensions/pcap/default — getCaptureScript', () => {
  it('linux 命令含 tcpdump + 端口 2575', () => {
    const cmd = pcapExtension.getCaptureScript('demo-device', 'linux')
    expect(cmd).toMatch(/tcpdump/)
    expect(cmd).toMatch(/2575/)
    expect(cmd).toMatch(/demo-device/)
  })

  it('darwin 命令含 tcpdump', () => {
    const cmd = pcapExtension.getCaptureScript('demo-device', 'darwin')
    expect(cmd).toMatch(/tcpdump/)
  })

  it('win32 命令含 tshark.exe', () => {
    const cmd = pcapExtension.getCaptureScript('demo-device', 'win32')
    expect(cmd).toMatch(/tshark\.exe/)
  })

  it('deviceId 为空抛 TypeError', () => {
    expect(() => pcapExtension.getCaptureScript('', 'linux')).toThrowError(
      /deviceId must be non-empty/
    )
  })

  it('不支持的 os 抛错', () => {
    expect(() =>
      pcapExtension.getCaptureScript('d', 'freebsd' as 'linux')
    ).toThrowError(/unsupported os/)
  })
})

describe('extensions/simulator/default — createMllpClient', () => {
  it('env 完整时 host/port/timeout 正确', () => {
    const env: EnvVars = {
      LIS_HOST: '10.0.0.5',
      LIS_PORT: 2575,
      LIS_MLLP_TIMEOUT_MS: 1234,
      LIS_SIMULATOR_ENABLED: true
    }
    const c = simulatorExtension.createMllpClient(env)
    expect(c.host).toBe('10.0.0.5')
    expect(c.port).toBe(2575)
    expect(c.timeoutMs).toBe(1234)
    expect(c.enabled).toBe(true)
  })

  it('env 缺失时用默认值', () => {
    const c = simulatorExtension.createMllpClient({})
    expect(c.host).toBe('127.0.0.1')
    expect(c.port).toBe(2575)
    expect(c.timeoutMs).toBe(5000)
    expect(c.enabled).toBe(false)
  })

  it('env 不是对象抛 TypeError', () => {
    expect(() =>
      simulatorExtension.createMllpClient(null as unknown as EnvVars)
    ).toThrowError(/env must be object/)
  })
})

describe('extensions/devices/demo-device — getMeta', () => {
  it('返回完整元数据', () => {
    const m = deviceExtension.getMeta()
    expect(m).toEqual({
      deviceId: 'demo-device',
      vendor: 'demo-vendor',
      targetLis: 'demo-lis',
      expectedAckMs: 200
    })
  })
})

describe('extensions/registry — _resetRegistryForTest', () => {
  it('reset 后 listIds/getDefaultId 都为空', async () => {
    await autoRegisterDefaults()
    expect(listIds('pcap').length).toBeGreaterThan(0)
    _resetRegistryForTest()
    expect(listIds('pcap')).toEqual([])
    expect(getDefaultId('pcap')).toBeNull()
  })
})
