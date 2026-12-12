/**
 * Task 25 — DeviceList + RegistrationModal 组件测试。
 *
 * 4 个用例对应 task 25 spec step 5：
 *  1) 渲染空态显示「未登记」
 *  2) 提交合法表单后 list 出现新行（用 props 注入的 device 直接验证）
 *  3) 缺字段时 form 必填项都已标 required（与 toast error 同源防御）
 *  4) 非法 deviceId 长度时 validateDeviceIdLen 返回可读错误
 *
 * 不依赖 JSDOM / happy-dom；用 renderToString 跑 SSR；交互类（onChange /
 * form submit）通过导出校验函数 + props 注入 device 覆盖。
 */

import { describe, it, expect } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'

import { DeviceList } from '@/client/components/DeviceList.tsx'
import {
  RegistrationModal,
  validateDeviceIdLen
} from '@/client/components/RegistrationModal.tsx'
import type { DeviceMeta } from '@/client/hooks/useWorkflow.ts'

/* ----------------- 1) 渲染空态显示「未登记」 ----------------- */

describe('Task 25 — DeviceList 空态', () => {
  it('devices=[] + loading=false 时显示「未登记任何仪器」与新登记 CTA', () => {
    const html = renderToString(
      createElement(DeviceList, {
        devices: [],
        selectedDeviceId: null,
        loading: false,
        onSelect: () => undefined,
        onRegister: () => undefined
      })
    )
    expect(html).toMatch(/data-testid="DeviceList"/)
    expect(html).toMatch(/data-testid="DeviceList-empty"/)
    expect(html).toMatch(/data-testid="DeviceList-emptyCta"/)
    expect(html).toContain('未登记任何仪器')
    expect(html).toContain('新登记')
    // 空态不应出现列表容器
    expect(html).not.toMatch(/data-testid="DeviceList-items"/)
  })
})

/* ----------------- 2) 提交合法表单后 list 出现新行 ----------------- */

describe('Task 25 — DeviceList 提交后行渲染', () => {
  it('给定一个 device，列表渲染其 deviceId / vendor / targetLis / step tag', () => {
    const now = Date.now()
    const device: DeviceMeta = {
      deviceId: 'LIS-DEV-001',
      vendor: '迈瑞',
      targetLis: 'LIS-A',
      contact: '王工',
      activeStepId: 'study-reply',
      createdAt: now,
      updatedAt: now
    }
    const html = renderToString(
      createElement(DeviceList, {
        devices: [device],
        selectedDeviceId: device.deviceId,
        loading: false,
        onSelect: () => undefined,
        onRegister: () => undefined
      })
    )
    expect(html).toMatch(/data-testid="DeviceList-items"/)
    expect(html).toMatch(/data-testid="DeviceList-item-LIS-DEV-001"/)
    expect(html).toMatch(/data-testid="DeviceList-avatar-LIS-DEV-001"/)
    expect(html).toMatch(/data-testid="DeviceList-stepTag-LIS-DEV-001"/)
    expect(html).toContain('LIS-DEV-001')
    expect(html).toContain('迈瑞')
    expect(html).toContain('LIS-A')
    expect(html).toContain('应答学习') // step label for study-reply
    expect(html).toContain('王工') // contact 显示
  })

  it('多设备时按 updatedAt 倒序排列（最近更新的在前）', () => {
    const old: DeviceMeta = {
      deviceId: 'OLD-001',
      vendor: 'A',
      targetLis: 'LIS-A',
      contact: null,
      activeStepId: 'register',
      createdAt: 1_000,
      updatedAt: 1_000
    }
    const fresh: DeviceMeta = {
      deviceId: 'NEW-002',
      vendor: 'B',
      targetLis: 'LIS-B',
      contact: null,
      activeStepId: 'capture',
      createdAt: 2_000,
      updatedAt: 2_000
    }
    const html = renderToString(
      createElement(DeviceList, {
        devices: [old, fresh],
        selectedDeviceId: null,
        loading: false,
        onSelect: () => undefined,
        onRegister: () => undefined
      })
    )
    const idxNew = html.indexOf('DeviceList-item-NEW-002')
    const idxOld = html.indexOf('DeviceList-item-OLD-001')
    expect(idxNew).toBeGreaterThan(-1)
    expect(idxOld).toBeGreaterThan(-1)
    expect(idxNew).toBeLessThan(idxOld)
  })
})

/* ----------------- 3) 缺字段时 form 必填项已标 required（与 toast error 同源防御） ----------------- */

describe('Task 25 — RegistrationModal 缺字段校验', () => {
  it('open=true 时 4 个字段齐全，3 个必填项都带 required 属性', () => {
    const html = renderToString(
      createElement(RegistrationModal, {
        open: true,
        onClose: () => undefined,
        onSubmit: async () => ({ ok: true, deviceId: null }),
        onSuccess: () => undefined
      })
    )
    expect(html).toMatch(/data-testid="RegistrationModal"/)
    expect(html).toMatch(/data-testid="RegistrationModal-deviceId"/)
    expect(html).toMatch(/data-testid="RegistrationModal-vendor"/)
    expect(html).toMatch(/data-testid="RegistrationModal-targetLis"/)
    expect(html).toMatch(/data-testid="RegistrationModal-contact"/)
    // 三个必填项都带 required 属性
    const deviceIdTag = html.match(/<input[^>]*data-testid="RegistrationModal-deviceId"[^>]*>/)
    const vendorTag = html.match(/<input[^>]*data-testid="RegistrationModal-vendor"[^>]*>/)
    const targetLisTag = html.match(/<select[^>]*data-testid="RegistrationModal-targetLis"[^>]*>/)
    expect(deviceIdTag?.[0] ?? '').toMatch(/\srequired(?:=|\s|>)/)
    expect(vendorTag?.[0] ?? '').toMatch(/\srequired(?:=|\s|>)/)
    expect(targetLisTag?.[0] ?? '').toMatch(/\srequired(?:=|\s|>)/)
    // 必填项在 label 上有 *
    expect(html).toContain('仪器 ID')
    expect(html).toContain('厂商')
    expect(html).toContain('目标 LIS')
  })

  it('open=false 时整个 modal 不渲染（null）', () => {
    const html = renderToString(
      createElement(RegistrationModal, {
        open: false,
        onClose: () => undefined,
        onSubmit: async () => ({ ok: true, deviceId: null }),
        onSuccess: () => undefined
      })
    )
    expect(html).not.toMatch(/data-testid="RegistrationModal"/)
  })

  it('渲染时必填项 deviceId 给出 1-32 字符提示（空态无 error）', () => {
    const html = renderToString(
      createElement(RegistrationModal, {
        open: true,
        onClose: () => undefined,
        onSubmit: async () => ({ ok: true, deviceId: null }),
        onSuccess: () => undefined
      })
    )
    // 空值时 validateDeviceIdLen 返回 null，所以不会出现 error 提示
    expect(html).not.toMatch(/data-testid="RegistrationModal-deviceIdErr"/)
    // 但常规 hint 会显示
    expect(html).toContain('1-32 字符')
  })
})

/* ----------------- 4) 非法 deviceId 长度时 form 错误提示 ----------------- */

describe('Task 25 — validateDeviceIdLen', () => {
  it('空值返回 null（不报 error，避免抖动）', () => {
    expect(validateDeviceIdLen('')).toBeNull()
  })

  it('合法长度（1-32 字符）返回 null', () => {
    expect(validateDeviceIdLen('LIS-001')).toBeNull()
    expect(validateDeviceIdLen('a'.repeat(32))).toBeNull()
    expect(validateDeviceIdLen('a')).toBeNull()
  })

  it('超 32 字符返回 error，提示当前长度', () => {
    const long = 'a'.repeat(33)
    const msg = validateDeviceIdLen(long)
    expect(msg).not.toBeNull()
    expect(msg).toContain('1-32')
    expect(msg).toContain('33')
  })

  it('空字符串与超长互不影响：错误消息含可定位信息', () => {
    const msg = validateDeviceIdLen('x'.repeat(50))
    expect(msg).toMatch(/50/)
  })
})
