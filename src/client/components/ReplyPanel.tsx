/**
 * ReplyPanel — Step 2「应答学习」左侧面板（plan §2.3 / Task 26）。
 *
 * 职责：
 *   - 粘贴厂商回复原文（textarea）；
 *   - 选择附件（本地文件，仅 UI 提示，文件内容由 onAdd 透传；服务端
 *     当前不接收文件二进制 — POST /api/upload/reply 仅收 replyText，
 *     附件名会作为 attachmentName 写入 audit_log 表，文件本体留本地）；
 *   - 提交按钮 → onAdd(text, file)；
 *   - 历史列表展示最近 3 条回复，每条 hover 显示完整时间戳；
 *   - 提交中 disabled + spinner；提交失败由 onAdd 返回的 promise reject
 *     决定，UI 仅用 console.error 兜底（toast 反馈由父级或后续 task 注入）。
 *
 * Props:
 *   - replies: VendorReply[]       历史回复列表（按时间倒序传入）
 *   - onAdd:   (text, file) => Promise<void>  提交回调
 *
 * 不引入外部状态管理；纯展示 + 表单；与 useWorkflow 解耦以便单独测。
 */

import { useCallback, useRef, useState } from 'react'

export interface VendorReply {
  id?: number
  deviceId: string
  stepId: string
  replyText: string
  at: number
  attachmentName?: string | null
}

export interface ReplyPanelProps {
  replies: VendorReply[]
  onAdd: (text: string, file: File | null) => Promise<void>
}

const HISTORY_LIMIT = 3
const TEXT_MAX = 2000

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatTsShort(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '-'
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatTsFull(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '-'
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  )
}

export function ReplyPanel({ replies, onAdd }: ReplyPanelProps): JSX.Element {
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const history = replies.slice(0, HISTORY_LIMIT)
  const trimmed = text.trim()
  const canSubmit = trimmed.length > 0 && !submitting

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null
    setFile(f)
  }, [])

  const handleClearFile = useCallback(() => {
    setFile(null)
    if (fileRef.current) {
      fileRef.current.value = ''
    }
  }, [])

  const handleSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      if (!canSubmit) return
      setSubmitting(true)
      try {
        await onAdd(trimmed, file)
        setText('')
        setFile(null)
        if (fileRef.current) {
          fileRef.current.value = ''
        }
      } catch (err) {
        // UI 仅兜底；toast 反馈由父级注入
        // eslint-disable-next-line no-console
        console.error('[ReplyPanel] onAdd 失败', err)
      } finally {
        setSubmitting(false)
      }
    },
    [canSubmit, trimmed, file, onAdd]
  )

  return (
    <div className="reply-panel" data-testid="ReplyPanel">
      <form className="reply-panel__form" onSubmit={handleSubmit}>
        <label className="reply-panel__label" htmlFor="ReplyPanel-textarea">
          厂商回复原文
        </label>
        <textarea
          id="ReplyPanel-textarea"
          className="reply-panel__textarea"
          value={text}
          onChange={(e) => setText(e.target.value.slice(0, TEXT_MAX))}
          placeholder="粘贴厂商邮件/工单/微信回复原文，便于 LLM 学习应答模式…"
          rows={6}
          maxLength={TEXT_MAX}
          disabled={submitting}
          data-testid="ReplyPanel-textarea"
        />
        <div className="reply-panel__toolbar">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => fileRef.current?.click()}
            disabled={submitting}
            data-testid="ReplyPanel-attachBtn"
          >
            附件
          </button>
          <input
            ref={fileRef}
            type="file"
            className="reply-panel__file"
            onChange={handleFileChange}
            disabled={submitting}
            data-testid="ReplyPanel-fileInput"
          />
          {file ? (
            <span className="reply-panel__file-tag" data-testid="ReplyPanel-fileTag">
              {file.name}
              <button
                type="button"
                className="reply-panel__file-remove"
                onClick={handleClearFile}
                aria-label="移除附件"
                data-testid="ReplyPanel-fileRemove"
              >
                ×
              </button>
            </span>
          ) : (
            <span className="reply-panel__hint">支持 PDF / 图片 / 文本 ≤ 5MB</span>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!canSubmit}
            data-testid="ReplyPanel-submit"
          >
            {submitting ? '提交中…' : '提交回复'}
          </button>
        </div>
      </form>

      <div className="reply-panel__history" data-testid="ReplyPanel-history">
        <h3 className="reply-panel__history-title">最近回复（{history.length}/3）</h3>
        {history.length === 0 ? (
          <p className="reply-panel__empty">尚无回复记录</p>
        ) : (
          <ul className="reply-panel__history-list">
            {history.map((r, idx) => (
              <li
                key={r.id ?? `r-${idx}-${r.at}`}
                className="reply-panel__history-item"
                title={formatTsFull(r.at)}
                data-testid={`ReplyPanel-historyItem-${idx}`}
              >
                <span className="reply-panel__history-time">{formatTsShort(r.at)}</span>
                <span className="reply-panel__history-text">
                  {r.replyText.length > 40
                    ? `${r.replyText.slice(0, 40)}…`
                    : r.replyText}
                </span>
                {r.attachmentName ? (
                  <span className="reply-panel__history-attach" aria-label="带附件">
                    📎
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
