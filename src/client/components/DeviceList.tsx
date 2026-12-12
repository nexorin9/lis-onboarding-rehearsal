/**
 * DeviceList — Step 1「建档登记」的主列表（plan §2.2 / Task 25）。
 *
 * 职责：
 *   - 列出已登记的仪器（deviceId / vendor / targetLis / activeStepId）；
 *   - 空态：CSS 绘制的「未登记任何仪器」插画 + 「新登记」CTA；
 *   - 点击「新登记」打开 Registration modal（由父组件控制 modal 开关，
 *     DeviceList 只负责 onRegister 回调与「数据已刷新」动画钩子）；
 *   - 点击行：调 onSelect(deviceId) — 后续 task 26+ 会把该 deviceId
 *     注入主路径做应答/抓包/规范差。
 *
 * 设计取向：
 *   - 视觉与 Toolbar / StepPanel 保持一致（tokens / hover / focus 圆角）；
 *   - 不依赖具体 React 路由：selected 由父组件持有。
 *   - loading 骨架 / 空态插画不外链图片（用 CSS + 字符 ✓ 即可达），不引
 *     入外部资产，方便内网部署。
 */

import { useMemo } from 'react'

import type { DeviceMeta } from '../hooks/useWorkflow.js'

export interface DeviceListProps {
  devices: DeviceMeta[]
  selectedDeviceId: string | null
  loading: boolean
  onSelect: (deviceId: string) => void
  onRegister: () => void
}

const STEP_LABELS: Record<string, string> = {
  register: '建档登记',
  'study-reply': '应答学习',
  capture: '现场抓包',
  'spec-delta': '协议规范',
  'trial-run': '试运行',
  'weekly-report': '周报汇总'
}

function stepLabel(stepId: string): string {
  return STEP_LABELS[stepId] ?? stepId
}

function vendorAvatarChar(vendor: string): string {
  if (!vendor) return '?'
  // 优先中文首字；若是 ASCII 则取首字母并大写
  const first = vendor.charAt(0)
  return /[A-Za-z]/.test(first) ? first.toUpperCase() : first
}

function formatTs(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '-'
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function DeviceList(props: DeviceListProps): JSX.Element {
  const { devices, selectedDeviceId, loading, onSelect, onRegister } = props

  const sorted = useMemo(() => {
    // 列表按 updatedAt 倒序；不修改原数组
    return [...devices].sort((a, b) => b.updatedAt - a.updatedAt)
  }, [devices])

  if (loading) {
    return (
      <div className="device-list" data-testid="DeviceList">
        <div className="device-list__header">
          <h2 className="device-list__title">已登记仪器</h2>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onRegister}
            disabled
            data-testid="DeviceList-registerBtn"
          >
            新登记
          </button>
        </div>
        <ul className="device-list__items" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="device-list__item device-list__item--skeleton">
              <span className="device-list__avatar" aria-hidden="true">
                &nbsp;
              </span>
              <span className="device-list__main">
                <span className="device-list__skeleton-line">&nbsp;</span>
                <span className="device-list__skeleton-line device-list__skeleton-line--short">
                  &nbsp;
                </span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  if (sorted.length === 0) {
    return (
      <div className="device-list device-list--empty" data-testid="DeviceList">
        <div className="device-list__header">
          <h2 className="device-list__title">已登记仪器</h2>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onRegister}
            data-testid="DeviceList-registerBtn"
          >
            新登记
          </button>
        </div>
        <div className="device-list__empty" data-testid="DeviceList-empty">
          {/* 空态插画：纯 CSS + 字符「○」叠加 — 不外链任何图片 */}
          <div className="device-list__empty-illustration" aria-hidden="true">
            <div className="device-list__empty-box">
              <div className="device-list__empty-pin" />
              <div className="device-list__empty-line device-list__empty-line--top" />
              <div className="device-list__empty-line device-list__empty-line--mid" />
              <div className="device-list__empty-line device-list__empty-line--bottom" />
            </div>
          </div>
          <p className="device-list__empty-title">未登记任何仪器</p>
          <p className="device-list__empty-sub">
            新仪器上线前先建档，再进入应答学习 / 现场抓包 / 协议规范 / 试运行 / 周报汇总。
          </p>
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onClick={onRegister}
            data-testid="DeviceList-emptyCta"
          >
            新登记
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="device-list" data-testid="DeviceList">
      <div className="device-list__header">
        <h2 className="device-list__title">
          已登记仪器 <span className="device-list__count">{sorted.length}</span>
        </h2>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={onRegister}
          data-testid="DeviceList-registerBtn"
        >
          新登记
        </button>
      </div>
      <ul className="device-list__items" data-testid="DeviceList-items">
        {sorted.map((d) => {
          const isActive = d.deviceId === selectedDeviceId
          return (
            <li
              key={d.deviceId}
              className={`device-list__item${isActive ? ' device-list__item--active' : ''}`}
              data-testid={`DeviceList-item-${d.deviceId}`}
              onClick={() => onSelect(d.deviceId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelect(d.deviceId)
                }
              }}
              role="button"
              tabIndex={0}
              aria-pressed={isActive}
            >
              <span
                className="device-list__avatar"
                aria-hidden="true"
                data-testid={`DeviceList-avatar-${d.deviceId}`}
              >
                {vendorAvatarChar(d.vendor)}
              </span>
              <span className="device-list__main">
                <span className="device-list__id" title={d.deviceId}>
                  {d.deviceId}
                </span>
                <span className="device-list__meta">
                  <span className="device-list__vendor">{d.vendor || '(未填厂商)'}</span>
                  <span className="device-list__sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="device-list__lis">LIS: {d.targetLis || '(未选目标)'}</span>
                  {d.contact ? (
                    <>
                      <span className="device-list__sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="device-list__contact">对接人 {d.contact}</span>
                    </>
                  ) : null}
                </span>
              </span>
              <span className="device-list__step">
                <span
                  className="device-list__step-tag"
                  data-testid={`DeviceList-stepTag-${d.deviceId}`}
                >
                  {stepLabel(d.activeStepId)}
                </span>
                <span className="device-list__time">更新 {formatTs(d.updatedAt)}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
