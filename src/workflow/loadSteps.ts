/**
 * 从 STEPS_CONFIG_PATH 读取 6 步声明式配置。
 *
 * 校验口径：
 * 1. 顶层 `version` 必填；`order[]` 与 `steps[]` 长度必须一致；
 * 2. `order[i]` 必须能在 `steps[]` 中找到对应 id；
 * 3. step id 唯一；每个 step 含 `title / toolbarButtons / layout.panels /
 *    onEnterCommand / advanceRule / ownerRole` 必填字段；
 * 4. toolbarButtons[].id 唯一（同一 step 内）；layout.panels[].id 唯一。
 *
 * 失败抛 `InvalidStepsConfigError`；路径/解析错误抛 `Error`。
 */

import { readFileSync } from 'node:fs'

import {
  type LayoutPanel,
  type ToolbarButton,
  type WorkflowStep,
  InvalidStepsConfigError
} from './types.js'

const REQUIRED_STEP_COUNT = 6

interface RawLayout {
  panels?: unknown
}

interface RawStep {
  id?: unknown
  title?: unknown
  toolbarButtons?: unknown
  layout?: unknown
  onEnterCommand?: unknown
  onExitCommand?: unknown
  advanceRule?: unknown
  ownerRole?: unknown
}

interface RawConfig {
  version?: unknown
  order?: unknown
  steps?: unknown
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function asString(v: unknown, field: string, stepId: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw new InvalidStepsConfigError(`step ${stepId}: field ${field} must be non-empty string`)
  }
  return v
}

function parseToolbarButtons(input: unknown, stepId: string): ToolbarButton[] {
  if (!Array.isArray(input)) {
    throw new InvalidStepsConfigError(`step ${stepId}: toolbarButtons must be an array`)
  }
  const seen = new Set<string>()
  const out: ToolbarButton[] = []
  input.forEach((raw, i) => {
    if (!isObject(raw)) {
      throw new InvalidStepsConfigError(
        `step ${stepId}: toolbarButtons[${i}] must be object`
      )
    }
    const id = asString(raw['id'], `toolbarButtons[${i}].id`, stepId)
    if (seen.has(id)) {
      throw new InvalidStepsConfigError(
        `step ${stepId}: duplicate toolbar button id ${id}`
      )
    }
    seen.add(id)
    const title = asString(raw['title'], `toolbarButtons[${i}].title`, stepId)
    const variantRaw = raw['variant']
    const variant: ToolbarButton['variant'] =
      variantRaw === 'primary' || variantRaw === 'secondary' || variantRaw === 'danger'
        ? variantRaw
        : 'secondary'
    const ownerRole = raw['ownerRole']
    const btn: ToolbarButton = {
      id,
      title,
      variant,
      ...(ownerRole === 'engineer' || ownerRole === 'lead' || ownerRole === 'admin'
        ? { ownerRole }
        : {})
    }
    out.push(btn)
  })
  return out
}

function parseLayout(input: unknown, stepId: string): { panels: LayoutPanel[] } {
  if (!isObject(input)) {
    throw new InvalidStepsConfigError(`step ${stepId}: layout must be object`)
  }
  const rawLayout = input as RawLayout
  if (!Array.isArray(rawLayout.panels)) {
    throw new InvalidStepsConfigError(`step ${stepId}: layout.panels must be array`)
  }
  const seen = new Set<string>()
  const panels: LayoutPanel[] = []
  rawLayout.panels.forEach((raw, i) => {
    if (!isObject(raw)) {
      throw new InvalidStepsConfigError(
        `step ${stepId}: layout.panels[${i}] must be object`
      )
    }
    const id = asString(raw['id'], `layout.panels[${i}].id`, stepId)
    if (seen.has(id)) {
      throw new InvalidStepsConfigError(`step ${stepId}: duplicate panel id ${id}`)
    }
    seen.add(id)
    const regionRaw = raw['region']
    const region: LayoutPanel['region'] =
      regionRaw === 'left' ||
      regionRaw === 'right' ||
      regionRaw === 'main' ||
      regionRaw === 'bottom' ||
      regionRaw === 'modal'
        ? regionRaw
        : 'main'
    const defaultOpen = raw['defaultOpen'] === true
    panels.push({ id, region, defaultOpen })
  })
  return { panels }
}

function parseOwnerRole(input: unknown, stepId: string): WorkflowStep['ownerRole'] {
  if (input === 'engineer' || input === 'lead' || input === 'admin') return input
  throw new InvalidStepsConfigError(
    `step ${stepId}: ownerRole must be one of engineer|lead|admin`
  )
}

export interface LoadedSteps {
  steps: WorkflowStep[]
  orderedIds: string[]
  version: number
}

/** 从绝对路径读 JSON 并解析为 6 步 WorkflowStep[]；不注入 onEnter/onExit 函数。 */
export function loadStepsFromPath(filePath: string): LoadedSteps {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`Cannot read steps config at ${filePath}: ${reason}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid JSON in steps config: ${reason}`)
  }
  return parseStepsConfig(parsed)
}

/** 已解析 JSON 的纯函数版本（测试用）。 */
export function parseStepsConfig(input: unknown): LoadedSteps {
  if (!isObject(input)) {
    throw new InvalidStepsConfigError('root must be an object')
  }
  const cfg = input as RawConfig
  if (typeof cfg.version !== 'number') {
    throw new InvalidStepsConfigError('version must be a number')
  }
  if (!Array.isArray(cfg.order)) {
    throw new InvalidStepsConfigError('order must be an array of step ids')
  }
  if (!Array.isArray(cfg.steps)) {
    throw new InvalidStepsConfigError('steps must be an array')
  }
  if (cfg.order.length !== REQUIRED_STEP_COUNT) {
    throw new InvalidStepsConfigError(
      `order length must be ${REQUIRED_STEP_COUNT} (got ${cfg.order.length})`
    )
  }
  if (cfg.steps.length !== REQUIRED_STEP_COUNT) {
    throw new InvalidStepsConfigError(
      `steps length must be ${REQUIRED_STEP_COUNT} (got ${cfg.steps.length})`
    )
  }
  const orderIds = cfg.order.map((v, i) => asString(v, `order[${i}]`, '<root>'))

  // 解析每个 step
  const stepById = new Map<string, WorkflowStep>()
  cfg.steps.forEach((rawStep, i) => {
    if (!isObject(rawStep)) {
      throw new InvalidStepsConfigError(`steps[${i}] must be object`)
    }
    const s = rawStep as RawStep
    const id = asString(s.id, 'id', `<steps[${i}]>`)
    if (stepById.has(id)) {
      throw new InvalidStepsConfigError(`duplicate step id: ${id}`)
    }
    const title = asString(s.title, 'title', id)
    const toolbarButtons = parseToolbarButtons(s.toolbarButtons, id)
    const layout = parseLayout(s.layout, id)
    const onEnterCommand = asString(s.onEnterCommand, 'onEnterCommand', id)
    const advanceRule = asString(s.advanceRule, 'advanceRule', id)
    const ownerRole = parseOwnerRole(s.ownerRole, id)
    const onExitCommand =
      typeof s.onExitCommand === 'string' && s.onExitCommand.length > 0
        ? (s.onExitCommand as string)
        : undefined
    const step: WorkflowStep = {
      id,
      title,
      index: 0, // 由 order 重排后回填
      toolbarButtons,
      layout,
      onEnterCommand,
      advanceRule,
      ownerRole,
      ...(onExitCommand !== undefined ? { onExitCommand } : {})
    }
    stepById.set(id, step)
  })

  // 按 order 重排并回填 index
  const orderedSteps: WorkflowStep[] = []
  for (let i = 0; i < orderIds.length; i++) {
    const id = orderIds[i]!
    const step = stepById.get(id)
    if (!step) {
      throw new InvalidStepsConfigError(
        `order[${i}] references missing step id: ${id}`
      )
    }
    orderedSteps.push({ ...step, index: i })
  }

  return {
    steps: orderedSteps,
    orderedIds: orderIds,
    version: cfg.version
  }
}
