/**
 * 客户端设计 tokens — 单一真源（按 plan §2.1 收口）。
 *
 * 用途：
 *   - globals.css 用 CSS 变量名 (`var(--color-primary)` 等) 引用；
 *   - 业务组件 / 通用工具用 TypeScript 强类型常量（`color.primary` 等），
 *     避免在 JSX / inline style 中散落魔法值。
 *
 * 改值原则：只在这里改；CSS 变量值保持与 TS 常量字面同步（两边改一处，dev 服
 * 务会立即重载）；上线前由 review 复核两边一致。
 */

/* ---------- 颜色 ---------- */

export const color = {
  /** 页面背景 */
  bg: '#f7f8fa',
  /** 主文字 */
  fg: '#1f2430',
  /** 弱化文字 / 标签 */
  muted: '#6b7280',
  /** 医院蓝主色（按钮、链接、选中态） */
  primary: '#1E40AF',
  /** 灰底次级按钮 */
  secondary: '#475569',
  /** 报错 / 失败 */
  danger: '#dc2626',
  /** 成功 / 已连接 */
  ok: '#16a34a',
  /** 警示 / 待办 */
  warn: '#d97706',
  /** 边框 / 分隔线 */
  border: '#e5e7eb',
  /** 卡片底色 */
  card: '#ffffff',
  /** 悬浮态淡蓝 */
  hover: '#eff6ff',
  /** 禁用态底色 */
  disabledBg: '#f1f5f9',
  /** 禁用态文字 */
  disabledFg: '#94a3b8'
} as const

export type ColorToken = keyof typeof color

/* ---------- 字体 ---------- */

export const font = {
  family:
    '"PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
  monoFamily:
    '"SFMono-Regular", "SF Mono", Menlo, Consolas, "Roboto Mono", monospace',
  size: {
    sm: 13,
    md: 14,
    lg: 16,
    xl: 20,
    h1: 24
  },
  weight: {
    normal: 400,
    medium: 500,
    semibold: 600,
    bold: 700
  } as const,
  lineHeight: {
    tight: 1.25,
    base: 1.5,
    relaxed: 1.7
  } as const
} as const

export type FontSizeToken = keyof typeof font.size
export type FontWeightToken = keyof typeof font.weight

/* ---------- 间距 ---------- */

export const space = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32
} as const

export type SpaceToken = keyof typeof space

/* ---------- 圆角 ---------- */

export const radius = {
  sm: 4,
  md: 6,
  lg: 8,
  pill: 999
} as const

export type RadiusToken = keyof typeof radius

/* ---------- 阴影 ---------- */

export const shadow = {
  /** 卡片默认阴影 */
  card: '0 1px 3px rgba(0, 0, 0, 0.08)',
  /** 浮层 / 模态 */
  overlay: '0 4px 16px rgba(0, 0, 0, 0.12)',
  /** 极轻：列表行分隔 */
  hairline: '0 0 0 1px rgba(0, 0, 0, 0.04)'
} as const

export type ShadowToken = keyof typeof shadow

/* ---------- 收口：CSS 变量映射（globals.css 引用） ---------- */

/**
 * 把所有 token 拍平成 { '--color-primary': '#1E40AF', ... } 形式。
 * globals.css 里以 :root { ... } 注入；同时提供给 React 端 inline style 用。
 */
export const cssVarMap: Readonly<Record<string, string>> = {
  // 颜色
  '--color-bg': color.bg,
  '--color-fg': color.fg,
  '--color-muted': color.muted,
  '--color-primary': color.primary,
  '--color-secondary': color.secondary,
  '--color-danger': color.danger,
  '--color-ok': color.ok,
  '--color-warn': color.warn,
  '--color-border': color.border,
  '--color-card': color.card,
  '--color-hover': color.hover,
  '--color-disabled-bg': color.disabledBg,
  '--color-disabled-fg': color.disabledFg,
  // 字体
  '--font-family': font.family,
  '--font-mono': font.monoFamily,
  '--font-size-sm': `${font.size.sm}px`,
  '--font-size-md': `${font.size.md}px`,
  '--font-size-lg': `${font.size.lg}px`,
  '--font-size-xl': `${font.size.xl}px`,
  '--font-size-h1': `${font.size.h1}px`,
  // 间距
  '--space-xs': `${space.xs}px`,
  '--space-sm': `${space.sm}px`,
  '--space-md': `${space.md}px`,
  '--space-lg': `${space.lg}px`,
  '--space-xl': `${space.xl}px`,
  '--space-xxl': `${space.xxl}px`,
  // 圆角
  '--radius-sm': `${radius.sm}px`,
  '--radius-md': `${radius.md}px`,
  '--radius-lg': `${radius.lg}px`,
  '--radius-pill': `${radius.pill}px`,
  // 阴影
  '--shadow-card': shadow.card,
  '--shadow-overlay': shadow.overlay,
  '--shadow-hairline': shadow.hairline
}

/** 在 SSR / 浏览器拿不到 :root 时手动把 token 注入 DOM（兜底用）。 */
export function injectCssVars(target: HTMLElement = document.documentElement): void {
  for (const [k, v] of Object.entries(cssVarMap)) {
    target.style.setProperty(k, v)
  }
}
