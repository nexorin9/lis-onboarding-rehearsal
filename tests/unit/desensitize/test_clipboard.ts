/**
 * clipboard.ts 单测（Task 27 验收依赖）。
 *
 * 在 vitest node 环境跑：环境内没有 window/document/navigator，
 * 全靠依赖注入 + vi.stubGlobal 模拟。
 *
 * 覆盖矩阵：
 *   - 入参非 string / 空串 → false
 *   - 路径 A：navigator.clipboard.writeText 成功 → true，不走 B
 *   - 路径 A 抛错（Permission denied 等）→ 自动回退路径 B
 *   - 路径 B：execCommand('copy') 返回 true → true
 *   - 路径 B：execCommand('copy') 返回 false → false
 *   - 路径 B：document.createElement 抛错 → false
 *   - 路径 A 与 B 都不可用 → false
 *   - isClipboardApiAvailable: secureContext=false → false
 *   - isClipboardApiAvailable: secureContext=true + writeText 是 fn → true
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  copyToClipboard,
  isClipboardApiAvailable,
  type DocumentLike,
  type NavigatorLike
} from '@/client/utils/clipboard.ts'

interface FakeExecDocument extends DocumentLike {
  execCommand: ReturnType<typeof vi.fn>
  createElement: ReturnType<typeof vi.fn>
  appendChild: ReturnType<typeof vi.fn>
  removeChild: ReturnType<typeof vi.fn>
}

function makeDoc(opts: {
  execCommandOk?: boolean
  throwOnCreate?: boolean
  throwOnExec?: boolean
} = {}): FakeExecDocument {
  const ta = {
    value: '',
    style: {} as Record<string, string>,
    focus: vi.fn(),
    select: vi.fn()
  }
  const createElement = vi.fn((tag: string) => {
    if (opts.throwOnCreate) throw new Error('createElement fail')
    if (tag !== 'textarea') throw new Error(`unexpected tag ${tag}`)
    return ta
  })
  const execCommand = vi.fn((cmd: string) => {
    if (opts.throwOnExec) throw new Error('exec fail')
    if (cmd !== 'copy') return false
    return opts.execCommandOk !== false
  })
  const appendChild = vi.fn()
  const removeChild = vi.fn()
  return {
    createElement,
    execCommand,
    body: { appendChild, removeChild },
    // @ts-expect-error — type narrowing for test
    appendChild,
    // @ts-expect-error
    removeChild
  } as unknown as FakeExecDocument
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('copyToClipboard — input validation', () => {
  it('空字符串 → false，不调用任何依赖', async () => {
    const nav: NavigatorLike = { clipboard: { writeText: vi.fn() } }
    const doc = makeDoc()
    const ok = await copyToClipboard('', { navigator: nav, document: doc })
    expect(ok).toBe(false)
    expect(nav.clipboard!.writeText).not.toHaveBeenCalled()
    expect(doc.createElement).not.toHaveBeenCalled()
  })

  it('非 string 入参 → false', async () => {
    const nav: NavigatorLike = { clipboard: { writeText: vi.fn() } }
    const doc = makeDoc()
    // @ts-expect-error — 故意错类型
    const ok = await copyToClipboard(null, { navigator: nav, document: doc })
    expect(ok).toBe(false)
  })
})

describe('copyToClipboard — 路径 A (navigator.clipboard)', () => {
  it('writeText resolve → true，不走 fallback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const nav: NavigatorLike = { clipboard: { writeText } }
    const doc = makeDoc()
    const ok = await copyToClipboard('hello', { navigator: nav, document: doc })
    expect(ok).toBe(true)
    expect(writeText).toHaveBeenCalledWith('hello')
    expect(doc.createElement).not.toHaveBeenCalled()
    expect(doc.execCommand).not.toHaveBeenCalled()
  })

  it('writeText reject → 走路径 B 且成功', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'))
    const nav: NavigatorLike = { clipboard: { writeText } }
    const doc = makeDoc({ execCommandOk: true })
    const ok = await copyToClipboard('hello', { navigator: nav, document: doc })
    expect(ok).toBe(true)
    expect(writeText).toHaveBeenCalled()
    expect(doc.createElement).toHaveBeenCalledWith('textarea')
    expect(doc.execCommand).toHaveBeenCalledWith('copy')
  })
})

describe('copyToClipboard — 路径 B (textarea + execCommand)', () => {
  it('clipboard undefined → 直接走路径 B，execCommand=true', async () => {
    const nav: NavigatorLike = {}
    const doc = makeDoc({ execCommandOk: true })
    const ok = await copyToClipboard('plain', { navigator: nav, document: doc })
    expect(ok).toBe(true)
    expect(doc.createElement).toHaveBeenCalledWith('textarea')
    expect(doc.appendChild).toHaveBeenCalled()
    expect(doc.execCommand).toHaveBeenCalledWith('copy')
    expect(doc.removeChild).toHaveBeenCalled()
  })

  it('execCommand 返回 false → false', async () => {
    const nav: NavigatorLike = {}
    const doc = makeDoc({ execCommandOk: false })
    const ok = await copyToClipboard('plain', { navigator: nav, document: doc })
    expect(ok).toBe(false)
    expect(doc.execCommand).toHaveBeenCalledWith('copy')
  })

  it('createElement 抛错 → false', async () => {
    const nav: NavigatorLike = {}
    const doc = makeDoc({ throwOnCreate: true })
    const ok = await copyToClipboard('plain', { navigator: nav, document: doc })
    expect(ok).toBe(false)
  })

  it('execCommand 抛错 → false', async () => {
    const nav: NavigatorLike = {}
    const doc = makeDoc({ throwOnExec: true })
    const ok = await copyToClipboard('plain', { navigator: nav, document: doc })
    expect(ok).toBe(false)
  })

  it('document 不可用 → false', async () => {
    const ok = await copyToClipboard('plain', { navigator: {}, document: null })
    expect(ok).toBe(false)
  })

  it('navigator 与 document 都不可用 → false', async () => {
    const ok = await copyToClipboard('plain', { navigator: null, document: null })
    expect(ok).toBe(false)
  })
})

describe('copyToClipboard — 没传 deps 时回退到全局 navigator/document', () => {
  it('未传 deps + 全局 navigator.clipboard 可用 → 走路径 A', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const ok = await copyToClipboard('hi')
    expect(ok).toBe(true)
    expect(writeText).toHaveBeenCalledWith('hi')
  })

  it('未传 deps + 全局 navigator undefined → false（不抛错）', async () => {
    vi.stubGlobal('navigator', undefined)
    vi.stubGlobal('document', undefined)
    const ok = await copyToClipboard('hi')
    expect(ok).toBe(false)
  })
})

describe('isClipboardApiAvailable', () => {
  it('secureContext=false → false', () => {
    const nav: NavigatorLike = { clipboard: { writeText: vi.fn() } }
    expect(isClipboardApiAvailable({ isSecureContext: false, navigator: nav })).toBe(false)
  })

  it('secureContext=true + writeText 存在 → true', () => {
    const nav: NavigatorLike = { clipboard: { writeText: vi.fn() } }
    expect(isClipboardApiAvailable({ isSecureContext: true, navigator: nav })).toBe(true)
  })

  it('secureContext=true + writeText 缺失 → false', () => {
    const nav: NavigatorLike = {}
    expect(isClipboardApiAvailable({ isSecureContext: true, navigator: nav })).toBe(false)
  })

  it('缺省 secureContext 但全局 window.isSecureContext=true + navigator.clipboard 存在 → true', () => {
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn() } })
    expect(isClipboardApiAvailable()).toBe(true)
  })
})
