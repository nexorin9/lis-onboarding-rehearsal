/**
 * RegistrationModal — Step 1「建档登记」表单（plan §2.2 / Task 25）。
 *
 * 字段：
 *   - deviceId  必填；1-32 字符；提交时 trim
 *   - vendor    必填；trim 后非空
 *   - contact   选填；对接人（厂商工程师姓名 / 微信 / 工号）
 *   - targetLis 必填；目标 LIS（与价表/通讯协议相关）
 *
 * 行为契约：
 *   - 提交时 disable + 显示 spinner；失败用 useToast().error() 提示
 *     并把 modal 留在原状态以便修订；成功后 modal 关闭 + DeviceList
 *     由 WS DEVICE_REGISTERED 事件自动刷新（hook 内已合并）。
 *   - 必填字段在提交时才校验（避免 onChange 抖动），但非法 deviceId
 *     长度会在 onChange 阶段就显示内联错误（用户每输入一字符即可看到）。
 *   - ESC 键关闭；点遮罩关闭；关闭时若正在提交，按钮 disabled，不响应
 *     关闭动作（避免半提交态）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useToast } from './feedback/index.js'
import type {
  DeviceRegistrationForm,
  RegisterDeviceResult
} from '../hooks/useWorkflow.js'

export interface RegistrationModalProps {
  open: boolean
  onClose: () => void
  /**
   * 真正的提交动作（来自 useWorkflow.registerDevice）。
   * 返回 RegisterDeviceResult；UI 仅做错误展示。
   */
  onSubmit: (form: DeviceRegistrationForm) => Promise<RegisterDeviceResult>
  /**
   * 提交成功后通知父组件（用于 DeviceList 主动 refresh / 选中态更新）。
   * 默认在 onSubmit resolve ok=true 后由 modal 内部关闭。
   */
  onSuccess?: (deviceId: string) => void
}

interface FormState {
  deviceId: string
  vendor: string
  contact: string
  targetLis: string
}

const EMPTY_FORM: FormState = {
  deviceId: '',
  vendor: '',
  contact: '',
  targetLis: ''
}

const DEVICE_ID_MIN = 1
const DEVICE_ID_MAX = 32

const TARGET_LIS_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'LIS-A', label: 'LIS-A（主流厂商·双通）' },
  { value: 'LIS-B', label: 'LIS-B（单工·ASCII）' },
  { value: 'LIS-C', label: 'LIS-C（区域平台·HL7 v2）' }
]

/** 仪器 ID 长度校验；导出供单元测试。空值返回 null（不报错），非空越界才报错。 */
export function validateDeviceIdLen(value: string): string | null {
  const len = value.length
  if (len === 0) return null
  if (len < DEVICE_ID_MIN || len > DEVICE_ID_MAX) {
    return `仪器 ID 长度需在 ${DEVICE_ID_MIN}-${DEVICE_ID_MAX} 字符（当前 ${len}）`
  }
  return null
}

export function RegistrationModal(props: RegistrationModalProps): JSX.Element | null {
  const { open, onClose, onSubmit, onSuccess } = props
  const toast = useToast()
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [submitting, setSubmitting] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof FormState, string>>>({})
  const firstFieldRef = useRef<HTMLInputElement | null>(null)

  // 打开时重置；关闭时清错误
  useEffect(() => {
    if (open) {
      setForm(EMPTY_FORM)
      setFieldErrors({})
      setSubmitting(false)
      // 自动聚焦到第一个字段（不影响 SSR 渲染；hook 在 client 端跑）
      const t = window.setTimeout(() => {
        firstFieldRef.current?.focus()
      }, 0)
      return () => {
        window.clearTimeout(t)
      }
    }
    return undefined
  }, [open])

  // ESC 关闭（提交中忽略）
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [open, submitting, onClose])

  const deviceIdErr = useMemo(() => validateDeviceIdLen(form.deviceId), [form.deviceId])

  const updateField = useCallback(
    (field: keyof FormState, value: string) => {
      setForm((prev) => ({ ...prev, [field]: value }))
      // 清掉之前的"提交时"错误
      setFieldErrors((prev) => {
        if (!prev[field]) return prev
        const { [field]: _omit, ...rest } = prev
        return rest
      })
    },
    []
  )

  const handleSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      if (submitting) return
      const deviceId = form.deviceId.trim()
      const vendor = form.vendor.trim()
      const targetLis = form.targetLis.trim()
      const contact = form.contact.trim()

      const errs: Partial<Record<keyof FormState, string>> = {}
      if (!deviceId) errs.deviceId = '请输入仪器 ID'
      else if (
        deviceId.length < DEVICE_ID_MIN ||
        deviceId.length > DEVICE_ID_MAX
      ) {
        errs.deviceId = `仪器 ID 长度需 ${DEVICE_ID_MIN}-${DEVICE_ID_MAX} 字符`
      }
      if (!vendor) errs.vendor = '请输入厂商'
      if (!targetLis) errs.targetLis = '请选择目标 LIS'

      if (Object.keys(errs).length > 0) {
        setFieldErrors(errs)
        toast.push({
          variant: 'error',
          title: '必填项未完成',
          message: Object.values(errs).filter(Boolean)[0] ?? '请检查表单'
        })
        return
      }

      setSubmitting(true)
      const result = await onSubmit({
        deviceId,
        vendor,
        targetLis,
        contact: contact.length > 0 ? contact : null,
        actor: null
      })
      setSubmitting(false)

      if (result.ok) {
        toast.push({
          variant: 'success',
          title: '已登记',
          message: `仪器 ${result.deviceId ?? deviceId} 已建档，可进入应答学习`
        })
        onSuccess?.(result.deviceId ?? deviceId)
        onClose()
        return
      }

      // 失败：toast.error + 留表单以便修订
      toast.push({
        variant: 'error',
        title: '建档失败',
        message: result.error ?? '未知错误，请稍后重试'
      })
    },
    [form, submitting, onSubmit, onSuccess, onClose, toast]
  )

  const handleOverlayClick = useCallback((): void => {
    if (submitting) return
    onClose()
  }, [submitting, onClose])

  if (!open) {
    return null
  }

  return (
    <div
      className="modal-overlay"
      data-testid="RegistrationModal"
      onClick={handleOverlayClick}
      role="presentation"
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="RegistrationModal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal__header">
          <h2 id="RegistrationModal-title" className="modal__title">
            新登记仪器
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={submitting}
            data-testid="RegistrationModal-closeBtn"
            aria-label="关闭"
          >
            ×
          </button>
        </header>
        <form className="modal__body" onSubmit={handleSubmit} noValidate>
          <div className="form-field">
            <label htmlFor="RegistrationModal-deviceId" className="form-field__label">
              仪器 ID<span className="form-field__required" aria-hidden="true">
                *
              </span>
            </label>
            <input
              id="RegistrationModal-deviceId"
              ref={firstFieldRef}
              type="text"
              className={`input${fieldErrors.deviceId ? ' input--error' : ''}`}
              value={form.deviceId}
              onChange={(e) => updateField('deviceId', e.target.value)}
              maxLength={DEVICE_ID_MAX}
              placeholder="例如 LIS-DEV-001"
              disabled={submitting}
              data-testid="RegistrationModal-deviceId"
              required
            />
            {fieldErrors.deviceId || deviceIdErr ? (
              <p className="form-field__hint form-field__hint--error" data-testid="RegistrationModal-deviceIdErr">
                {fieldErrors.deviceId ?? deviceIdErr}
              </p>
            ) : (
              <p className="form-field__hint">1-32 字符；建议贴仪器出厂编号或院内编号</p>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="RegistrationModal-vendor" className="form-field__label">
              厂商<span className="form-field__required" aria-hidden="true">
                *
              </span>
            </label>
            <input
              id="RegistrationModal-vendor"
              type="text"
              className={`input${fieldErrors.vendor ? ' input--error' : ''}`}
              value={form.vendor}
              onChange={(e) => updateField('vendor', e.target.value)}
              maxLength={64}
              placeholder="例如 迈瑞 / 贝克曼 / 罗氏"
              disabled={submitting}
              data-testid="RegistrationModal-vendor"
              required
            />
            {fieldErrors.vendor ? (
              <p className="form-field__hint form-field__hint--error">{fieldErrors.vendor}</p>
            ) : null}
          </div>

          <div className="form-field">
            <label htmlFor="RegistrationModal-targetLis" className="form-field__label">
              目标 LIS<span className="form-field__required" aria-hidden="true">
                *
              </span>
            </label>
            <select
              id="RegistrationModal-targetLis"
              className={`select${fieldErrors.targetLis ? ' input--error' : ''}`}
              value={form.targetLis}
              onChange={(e) => updateField('targetLis', e.target.value)}
              disabled={submitting}
              data-testid="RegistrationModal-targetLis"
              required
            >
              <option value="" disabled>
                请选择
              </option>
              {TARGET_LIS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            {fieldErrors.targetLis ? (
              <p className="form-field__hint form-field__hint--error">{fieldErrors.targetLis}</p>
            ) : (
              <p className="form-field__hint">与医院现行 LIS 网关对齐；选错后续协议解析会报错</p>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="RegistrationModal-contact" className="form-field__label">
              对接人
              <span className="form-field__optional" aria-hidden="true">
                （选填）
              </span>
            </label>
            <input
              id="RegistrationModal-contact"
              type="text"
              className="input"
              value={form.contact}
              onChange={(e) => updateField('contact', e.target.value)}
              maxLength={64}
              placeholder="姓名 / 工号 / 微信皆可"
              disabled={submitting}
              data-testid="RegistrationModal-contact"
            />
            <p className="form-field__hint">后续应答异常时回溯用；非必填</p>
          </div>

          <footer className="modal__footer">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={submitting}
              data-testid="RegistrationModal-cancelBtn"
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
              data-testid="RegistrationModal-submitBtn"
            >
              {submitting ? (
                <>
                  <span className="toolbar__spinner" aria-hidden="true" />
                  提交中...
                </>
              ) : (
                '确认登记'
              )}
            </button>
          </footer>
        </form>
      </div>
    </div>
  )
}
