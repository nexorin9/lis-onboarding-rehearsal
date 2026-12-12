/**
 * Step 3「抓包」主内容面板（ContentSlot 内的业务组件）— Task 29
 *
 * 行为：
 *  - 收到 useWorkflow 推送的 SCRIPT_READY 事件 → 渲染抓包命令到 <pre> + 一键复制按钮；
 *  - 上传 .pcap 文件 → FormData POST /api/upload/pcap（字段：file、deviceId）；
 *  - 上传成功后服务端会广播 UPLOAD_DONE（带 obxFields[]），本组件用
 *    PcapViewer 渲染解析后的 OBX 字段流（脱敏、按需分页）；
 *  - 上传失败 → toast.error，UI 不前进。
 *
 * 抓包命令**不**在进程内执行 —— 信息科需要在仪器所在网段的笔记本上拷贝命令
 * 执行；本面板只负责把"现在轮到抓包"的命令文本传过去。
 *
 * 本组件只读 useWorkflow 的 state（scriptReady / uploadDone）；不直接 fetch
 * WS，由 useWorkflow hook 统一收事件。
 */

import { useCallback, useMemo, useState } from 'react'

import { useToast } from './feedback/index.js'
import { PcapViewer, type ObxFieldVM } from './PcapViewer.js'
import type {
  ScriptReadyPayload,
  UploadDonePayload
} from '../hooks/useWorkflow.js'

export interface CapturePanelProps {
  deviceId: string
  scriptReady: ScriptReadyPayload | null
  uploadDone: UploadDonePayload | null
}

const MAX_BYTES = 64 * 1024 * 1024

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i >= 0 ? p.slice(i + 1) : p
}

function bytesToHuman(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

function osLabel(os: ScriptReadyPayload['os']): string {
  switch (os) {
    case 'linux':
      return 'Linux'
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    default:
      return os
  }
}

export function CapturePanel(props: CapturePanelProps): JSX.Element {
  const { deviceId, scriptReady, uploadDone } = props
  const toast = useToast()
  const [uploading, setUploading] = useState(false)
  const [fileName, setFileName] = useState<string | null>(null)

  const handleCopy = useCallback(async () => {
    if (!scriptReady) return
    const text = scriptReady.script
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text)
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'absolute'
        ta.style.left = '-9999px'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
      toast.push({
        variant: 'success',
        title: '已复制抓包命令',
        description: `当前 ${osLabel(scriptReady.os)} 环境`
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      toast.push({
        variant: 'error',
        title: '复制失败',
        description: msg
      })
    }
  }, [scriptReady, toast])

  const handleFile = useCallback(
    async (file: File) => {
      if (!deviceId) {
        toast.push({
          variant: 'error',
          title: '设备 ID 缺失',
          description: '请先在 Step 1 完成建档登记'
        })
        return
      }
      if (file.size > MAX_BYTES) {
        toast.push({
          variant: 'error',
          title: '文件过大',
          description: `上限 ${bytesToHuman(MAX_BYTES)}，当前 ${bytesToHuman(file.size)}`
        })
        return
      }
      setUploading(true)
      setFileName(file.name)
      try {
        const fd = new FormData()
        fd.append('file', file, file.name)
        fd.append('deviceId', deviceId)
        const res = await fetch('/api/upload/pcap', {
          method: 'POST',
          body: fd
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          reused?: boolean
          frames?: number | null
          sizeBytes?: number
          code?: string
          message?: string
        }
        if (!res.ok || body.ok === false) {
          toast.push({
            variant: 'error',
            title: '上传失败',
            description: body.message ?? `HTTP ${res.status}`
          })
          return
        }
        const description = body.reused
          ? `pcap 已存在（sha256 命中） · 帧数 ${body.frames ?? '—'}`
          : `pcap 已落库 · 帧数 ${body.frames ?? '—'} · 大小 ${bytesToHuman(
              body.sizeBytes ?? file.size
            )}`
        toast.push({
          variant: 'success',
          title: '上传完成',
          description
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        toast.push({
          variant: 'error',
          title: '上传异常',
          description: msg
        })
      } finally {
        setUploading(false)
      }
    },
    [deviceId, toast]
  )

  const onPickFile = useCallback(
    (ev: React.ChangeEvent<HTMLInputElement>) => {
      const f = ev.target.files?.[0] ?? null
      if (f) {
        void handleFile(f)
      }
      // 允许重新选同一文件
      ev.target.value = ''
    },
    [handleFile]
  )

  const obxFields: ObxFieldVM[] = useMemo(() => {
    if (!uploadDone) return []
    return uploadDone.obxFields.map((o) => ({
      setId: o.setId,
      valueType: o.valueType,
      observationIdentifier: o.observationIdentifier,
      observationValue: o.observationValue,
      units: o.units,
      referenceRange: o.referenceRange,
      abnormalFlags: o.abnormalFlags,
      resultStatus: o.resultStatus
    }))
  }, [uploadDone])

  return (
    <section className="capture-panel" data-testid="CapturePanel">
      <header className="capture-panel__header">
        <h2>抓包（pcap）</h2>
        <p className="muted">
          设备：<code>{deviceId}</code>
          {scriptReady
            ? ` · 当前命令已就绪（${osLabel(scriptReady.os)} / ${scriptReady.extensionId}）`
            : ' · 等待 SCRIPT_READY…'}
        </p>
      </header>

      {scriptReady ? (
        <div className="capture-panel__script" data-testid="CapturePanel-script">
          <div className="capture-panel__script-toolbar">
            <strong>抓包命令</strong>
            <button
              type="button"
              data-testid="CapturePanel-copyBtn"
              className="btn btn--secondary"
              onClick={handleCopy}
            >
              复制命令
            </button>
          </div>
          <pre
            className="capture-panel__pre"
            data-testid="CapturePanel-scriptPre"
          >
            {scriptReady.script}
          </pre>
        </div>
      ) : (
        <div className="capture-panel__no-script" data-testid="CapturePanel-noScript">
          尚未收到抓包命令。请确认本步已通过 onEnter 推进，或在 Step 2 「应答学习」完成后切换到本步。
        </div>
      )}

      <div className="capture-panel__upload" data-testid="CapturePanel-upload">
        <label className="capture-panel__upload-label" htmlFor="capture-pcap-input">
          上传抓包文件（.pcap）
        </label>
        <input
          id="capture-pcap-input"
          data-testid="CapturePanel-fileInput"
          type="file"
          accept=".pcap,application/vnd.tcpdump.pcap,application/octet-stream"
          onChange={onPickFile}
          disabled={uploading}
        />
        {uploading ? (
          <span className="capture-panel__uploading" data-testid="CapturePanel-uploading">
            上传中… {fileName ? basename(fileName) : ''}
          </span>
        ) : null}
      </div>

      {uploadDone ? (
        <div className="capture-panel__result" data-testid="CapturePanel-result">
          <h3>解析结果（sha256 前 12 位 {uploadDone.sha256.slice(0, 12)}…）</h3>
          <p className="muted">
            TCP 帧数：<strong>{uploadDone.frames}</strong> · OBX 字段数：
            <strong>{obxFields.length}</strong>
          </p>
          <PcapViewer obxFields={obxFields} />
        </div>
      ) : (
        <div className="capture-panel__no-result" data-testid="CapturePanel-noResult">
          上传成功后此处会显示 OBX 字段流。
        </div>
      )}
    </section>
  )
}

export default CapturePanel
