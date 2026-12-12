/**
 * WeeklyReportButton — 一键生成 + 复制周报到剪贴板（Task 27 重构版）。
 *
 * 业务流：
 *   1) onClick → runWeeklyReportFlow(...)（见下方）
 *   2) flow 内部按顺序：
 *      a) POST /api/reports/generate（带 weekIso 形参）→ 拿到 { weekIso, mdPath, ... }
 *      b) GET /api/reports/<weekIso>.md 拿 .md 原文（已落盘）
 *      c) copyToClipboard(mdText) 走 navigator.clipboard → textarea 降级
 *   3) UI 据 flow 返回值：
 *      - { state: 'done',  info, copied:true }  → 成功 + 复制成功
 *      - { state: 'done',  info, copied:false } → 成功 + 复制失败（toast 提示改用下载）
 *      - { state: 'error', error }              → 任一阶段失败，toast.error
 *
 * 验收口径（与 spec §2.2 / Task 27 描述对齐）：
 *   - 任一阶段失败 → toast.error 文案携带 code + message
 *   - 复制失败不阻断 done 状态（产物已落盘，用户可改用下载）
 *   - 失败后 2s 内可重试（按钮恢复 idle；不做冷却）
 *
 * 与 Task 13 旧版的差异：
 *   - 旧：Props={ weekIso?, fetcher?, className?, disabled? }，clipboard 逻辑内联
 *   - 新：Props={ weekIso, onGenerated, fetcher?, className?, disabled? }
 *        onGenerated(markdown) 回调让调用方决定如何消费产物
 *        纯逻辑 runWeeklyReportFlow 抽到独立函数 → 便于在 node 环境测
 *   - 依赖提取到 utils/clipboard.ts，单测覆盖 3 路径
 */

import { useCallback, useState } from 'react'
import { useToast } from './feedback/index.js'
import { copyToClipboard, type CopyToClipboardDeps } from '../utils/clipboard.js'

export type WeeklyReportState = 'idle' | 'generating' | 'done' | 'error'

export interface WeeklyReportInfo {
  weekIso: string
  weekStart: number
  weekEnd: number
  deviceCount: number
  snapshotCount: number
  replyCount: number
  ackCount: number
  nakCount: number
  timeoutCount: number
  mdPath: string
  csvPath: string
  mdBytes: number
  csvBytes: number
}

export interface WeeklyReportFlowDeps {
  fetcher?: typeof fetch
  clipboard?: CopyToClipboardDeps
}

export type WeeklyReportFlowResult =
  | { state: 'done'; info: WeeklyReportInfo; markdown: string; copied: boolean }
  | { state: 'error'; error: string; phase: 'generate' | 'read-md' | 'copy' }

const DEFAULT_DONE_LABEL_MS = 2000

/**
 * 端到端纯函数：发请求 → 拉 .md → 写剪贴板。
 * 可在 vitest 直接注入 fetcher / clipboard 依赖，无 React 依赖。
 */
export async function runWeeklyReportFlow(
  weekIso: string,
  deps: WeeklyReportFlowDeps = {}
): Promise<WeeklyReportFlowResult> {
  const fetcher = deps.fetcher ?? (typeof fetch !== 'undefined' ? fetch : undefined)
  if (!fetcher) {
    return { state: 'error', error: 'fetch 不可用（SSR 环境）', phase: 'generate' }
  }
  if (typeof weekIso !== 'string' || weekIso.length === 0) {
    return { state: 'error', error: 'weekIso 必填', phase: 'generate' }
  }

  // Phase 1: POST /api/reports/generate
  let generateResp: Response
  try {
    generateResp = await fetcher('/api/reports/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ weekIso })
    })
  } catch (err) {
    return {
      state: 'error',
      error: `请求失败: ${err instanceof Error ? err.message : String(err)}`,
      phase: 'generate'
    }
  }
  if (!generateResp.ok) {
    const errJson = (await generateResp.json().catch(() => ({}))) as {
      code?: string
      message?: string
    }
    const msg = errJson.message ?? `HTTP ${generateResp.status}`
    return { state: 'error', error: `${errJson.code ?? 'ERROR'}: ${msg}`, phase: 'generate' }
  }
  let info: WeeklyReportInfo
  try {
    info = (await generateResp.json()) as WeeklyReportInfo
  } catch (err) {
    return {
      state: 'error',
      error: `解析 generate 响应失败: ${err instanceof Error ? err.message : String(err)}`,
      phase: 'generate'
    }
  }

  // Phase 2: GET /api/reports/<weekIso>.md
  let mdText: string
  try {
    const mdResp = await fetcher(`/api/reports/${encodeURIComponent(info.weekIso)}.md`)
    if (!mdResp.ok) {
      return {
        state: 'error',
        error: `读 .md 失败: HTTP ${mdResp.status}`,
        phase: 'read-md'
      }
    }
    mdText = await mdResp.text()
  } catch (err) {
    return {
      state: 'error',
      error: `读 .md 异常: ${err instanceof Error ? err.message : String(err)}`,
      phase: 'read-md'
    }
  }

  // Phase 3: 复制到剪贴板（失败不阻断 done）
  const copied = await copyToClipboard(mdText, deps.clipboard)
  return { state: 'done', info, markdown: mdText, copied }
}

export interface WeeklyReportButtonProps {
  /** 必填：要生成的 ISO 周（来自父级 activeStep / Toolbar 注入） */
  weekIso: string
  /** 周报生成完成后回调（带 markdown 原文），父级可决定下载 / 二次加工 */
  onGenerated: (md: string, info: WeeklyReportInfo) => void
  /** 调试注入：自定义 fetch（默认走 window.fetch） */
  fetcher?: typeof fetch
  /** 调试注入：自定义 clipboard 依赖（默认走全局 navigator/document） */
  clipboard?: CopyToClipboardDeps
  className?: string
  disabled?: boolean
  /** 调试：自定义 done 态停留时长（默认 2000ms） */
  doneHoldMs?: number
}

export function WeeklyReportButton(props: WeeklyReportButtonProps): JSX.Element {
  const fetcher = props.fetcher ?? (typeof fetch !== 'undefined' ? fetch : undefined)
  const toast = useToast()
  const [state, setState] = useState<WeeklyReportState>('idle')
  const [lastInfo, setLastInfo] = useState<WeeklyReportInfo | null>(null)
  const [lastError, setLastError] = useState<string | null>(null)
  const [lastCopied, setLastCopied] = useState<boolean>(false)

  const onClick = useCallback(async () => {
    if (state === 'generating') return
    if (!fetcher) {
      const msg = 'fetch 不可用（SSR 环境）'
      setState('error')
      setLastError(msg)
      toast.push({ variant: 'error', title: '周报生成失败', description: msg })
      return
    }
    setState('generating')
    setLastError(null)
    const result = await runWeeklyReportFlow(props.weekIso, {
      fetcher: props.fetcher,
      clipboard: props.clipboard
    })
    if (result.state === 'error') {
      setState('error')
      setLastError(result.error)
      toast.push({
        variant: 'error',
        title: '周报生成失败',
        description: result.error,
        durationMs: 6000
      })
      return
    }
    setLastInfo(result.info)
    setLastCopied(result.copied)
    setState('done')
    props.onGenerated(result.markdown, result.info)
    toast.push({
      variant: result.copied ? 'success' : 'warn',
      title: '周报已生成',
      description:
        `${result.info.weekIso} · 仪器 ${result.info.deviceCount} 台 · 步 ${result.info.snapshotCount} 次 · ` +
        `回复 ${result.info.replyCount} 条` +
        (result.copied ? ' · 已复制 Markdown' : ' · 复制失败请手动下载'),
      durationMs: 4000
    })
    const hold = props.doneHoldMs ?? DEFAULT_DONE_LABEL_MS
    window.setTimeout(() => {
      setState((s) => (s === 'done' ? 'idle' : s))
    }, hold)
  }, [state, fetcher, props])

  const label =
    state === 'generating'
      ? '正在生成…'
      : state === 'done'
        ? lastCopied
          ? '已生成 · 已复制'
          : '已生成 · 复制失败'
        : state === 'error'
          ? '重试'
          : '生成本周周报'

  return (
    <div
      className={props.className}
      data-testid="WeeklyReportButton"
      data-state={state}
      data-copied={lastCopied ? 'true' : 'false'}
      data-week-iso={props.weekIso}
      style={{ display: 'inline-flex', flexDirection: 'column', gap: 6 }}
    >
      <button
        type="button"
        onClick={onClick}
        disabled={props.disabled || state === 'generating'}
        aria-busy={state === 'generating'}
        data-testid="WeeklyReportButton-trigger"
        style={{
          padding: '8px 14px',
          borderRadius: 6,
          border: '1px solid ' + (state === 'error' ? '#d4380d' : '#1d39c4'),
          background: state === 'done' ? '#52c41a' : state === 'error' ? '#fff1f0' : '#1d39c4',
          color: state === 'error' ? '#a8071a' : '#fff',
          fontSize: 14,
          fontWeight: 500,
          cursor: state === 'generating' ? 'wait' : 'pointer',
          transition: 'background 0.15s ease, border-color 0.15s ease',
          opacity: props.disabled ? 0.5 : 1
        }}
      >
        {label}
      </button>
      {lastInfo && state === 'done' ? (
        <span
          style={{
            fontSize: 12,
            color: '#389e0d',
            fontVariantNumeric: 'tabular-nums'
          }}
        >
          {lastInfo.weekIso} · {lastInfo.mdBytes}B / {lastInfo.csvBytes}B · ACK{' '}
          {lastInfo.ackCount} / NAK {lastInfo.nakCount}
        </span>
      ) : null}
      {state === 'error' && lastError ? (
        <span
          role="alert"
          style={{
            fontSize: 12,
            color: '#a8071a',
            maxWidth: 360,
            wordBreak: 'break-word'
          }}
        >
          {lastError}
        </span>
      ) : null}
    </div>
  )
}
