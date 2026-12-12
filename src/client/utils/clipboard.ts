/**
 * 剪贴板写入小工具 — 浏览器 clipboard API 不可用时降级到 textarea + execCommand。
 *
 * 业务上下文（plan §2.2 / Task 27）：
 *   - WeeklyReportButton 在 step 6「周报闭环」点击后需要把生成的 .md
 *     复制到系统剪贴板，方便信息科直接粘贴到 OA / 邮件 / 微信里给科长/医保办。
 *   - 部署环境可能跑在 **非 HTTPS** 内网 http://10.x.x.x 上 —— 此时
 *     `navigator.clipboard` 在多数浏览器里为 undefined（安全上下文限制），
 *     必须有兜底。
 *   - `execCommand('copy')` 已被主流浏览器标 deprecated 但仍可用；本项目
 *     **不**做长期依赖，只在 clipboard API 不可达时退一档满足"不阻断用户"，
 *     并在 UI 上明示 fallback（WeeklyReportButton 会读 copyToClipboard 返回值）。
 *
 * 约束：
 *   - 纯函数 + 显式依赖注入（navigator/document 可从外部传入），便于 vitest
 *     在 node 环境直接 stub。
 *   - **不抛错**：catch 一切异常后返回 false（业务层据返回值决定 toast 文案）。
 *   - 不引入第三方依赖（clipboard-polyfill 等）；减少 bundle 与兼容性风险。
 */

export interface ClipboardLike {
  /** 写文本到剪贴板；拒绝时 throw。 */
  writeText?: (text: string) => Promise<void>
}

export interface TextareaLike {
  value: string
  style: Record<string, string>
  focus(): void
  select(): void
}

export interface DocumentLike {
  createElement(tag: 'textarea'): TextareaLike
  body: {
    appendChild(el: TextareaLike): void
    removeChild(el: TextareaLike): void
  }
  execCommand(cmd: 'copy'): boolean
}

export interface NavigatorLike {
  clipboard?: ClipboardLike
}

export interface CopyToClipboardDeps {
  navigator?: NavigatorLike | null
  document?: DocumentLike | null
}

/**
 * 把 text 写到剪贴板；优先 navigator.clipboard，失败回退 textarea+execCommand。
 * 永不抛错 —— 任何异常都被吞掉并返回 false。
 *
 * @returns true 表示 copy 成功；false 表示两种路径都失败（调用方应 toast 提示）
 */
export async function copyToClipboard(
  text: string,
  deps: CopyToClipboardDeps = {}
): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) {
    return false
  }
  const nav =
    deps.navigator !== undefined
      ? deps.navigator
      : typeof navigator !== 'undefined'
        ? (navigator as unknown as NavigatorLike)
        : null
  const doc =
    deps.document !== undefined
      ? deps.document
      : typeof document !== 'undefined'
        ? (document as unknown as DocumentLike)
        : null

  // 路径 A：navigator.clipboard.writeText（仅 https / localhost 可用）
  if (nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(text)
      return true
    } catch {
      // 浏览器允许（Permission denied / Document is not focused） → 退回路径 B
    }
  }

  // 路径 B：textarea + execCommand('copy') 兜底
  if (doc && typeof doc.createElement === 'function' && doc.body) {
    let ta: TextareaLike | null = null
    try {
      ta = doc.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      ta.style.top = '0'
      ta.style.opacity = '0'
      doc.body.appendChild(ta)
      ta.focus()
      ta.select()
      const ok = doc.execCommand('copy')
      return ok === true
    } catch {
      return false
    } finally {
      if (ta && doc.body) {
        try {
          doc.body.removeChild(ta)
        } catch {
          /* ignore — DOM 已被卸载 */
        }
      }
    }
  }

  return false
}

/**
 * 当前环境是否**预期** navigator.clipboard.writeText 会被允许。
 * 用于：
 *   - UI 在按钮 hover 提示「如本机浏览器禁用剪贴板权限，请改用『下载 .md』」
 *   - 测试断言（https 环境 vs http 内网环境）
 *
 * 判定口径（与 spec §2.2 一致）：
 *   - 全局 window.isSecureContext === true（https / localhost / 受信内网）
 *   - AND navigator.clipboard?.writeText 是 function
 *
 * env 形参主要用于测试注入；未传时从全局 window / navigator 读。
 */
export interface IsClipboardApiAvailableEnv {
  isSecureContext?: boolean
  navigator?: NavigatorLike | null
}

export function isClipboardApiAvailable(env: IsClipboardApiAvailableEnv = {}): boolean {
  const globalWindow: { isSecureContext?: boolean } | undefined =
    typeof window !== 'undefined'
      ? (window as unknown as { isSecureContext?: boolean })
      : undefined
  const globalNav: NavigatorLike | undefined =
    typeof navigator !== 'undefined'
      ? (navigator as unknown as NavigatorLike)
      : undefined

  const isSecure =
    typeof env.isSecureContext === 'boolean'
      ? env.isSecureContext
      : globalWindow
        ? Boolean(globalWindow.isSecureContext)
        : false
  const nav =
    env.navigator !== undefined ? env.navigator : globalNav ?? null
  if (!isSecure) return false
  if (!nav?.clipboard?.writeText) return false
  return true
}
