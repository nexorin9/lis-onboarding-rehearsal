/**
 * weekly.ts 单元测试（Task 13）
 *
 * 覆盖：
 *   - isoWeekOf 取当前 ISO 周字符串
 *   - parseIsoWeek 正确反解 weekStart / weekEnd
 *   - generateWeekly 在空库上生成 .md 含 4 个二级标题、.csv 只有表头
 *   - generateWeekly 在 2 设备 + 5 步快照 + 3 厂商回复 + 2 MLLP ack/nak
 *     上生成 ≥ 40 行 .md，CSV 行数 = 设备数 + 1
 *   - writeWeeklyReport 落盘到 reportsDir
 *   - bad weekIso 抛错
 *
 * 注意：better-sqlite3 不允许对 :memory: 库走 readonly 模式，所以本测试套
 * 用 mkdtempSync 给每个 beforeEach 写一个临时 .db 文件，用完即删。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isoWeekOf,
  parseIsoWeek,
  generateWeekly,
  writeWeeklyReport
} from '@/reports/weekly.ts'
import { openStore, type Store } from '@/store/db.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'

let store: Store
let tmpRoot: string
let tmpDbPath: string
let tmpReportsDir: string

const FIXED_NOW = new Date('2026-10-15T10:00:00+08:00') // 周四
const CURRENT_ISO_WEEK = '2026-W42' // 2026-10-12 (Mon) ~ 2026-10-19 (Sun)

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'lis-weekly-'))
  tmpDbPath = join(tmpRoot, 'fixture.db')
  tmpReportsDir = join(tmpRoot, 'reports')
  store = openStore({ dbPath: tmpDbPath })
})

afterEach(() => {
  try {
    store?.close()
  } catch {
    // ignore
  }
  if (tmpRoot && existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

describe('isoWeek helpers', () => {
  it('isoWeekOf returns YYYY-Wxx', () => {
    const w = isoWeekOf(new Date('2026-01-01T00:00:00Z'))
    expect(w).toMatch(/^\d{4}-W\d{2}$/)
    // 2026-01-01 是周四 → 落在 2026-W01
    expect(w).toBe('2026-W01')
  })

  it('isoWeekOf for the fixed fixture Thu 2026-10-15', () => {
    expect(isoWeekOf(FIXED_NOW)).toBe(CURRENT_ISO_WEEK)
  })

  it('parseIsoWeek returns Monday 00:00 → next Monday 00:00', () => {
    const { weekStart, weekEnd } = parseIsoWeek('2026-W42')
    const start = new Date(weekStart)
    const end = new Date(weekEnd)
    expect(start.getFullYear()).toBe(2026)
    expect(start.getMonth()).toBe(9) // Oct
    expect(start.getDate()).toBe(12)
    expect(start.getHours()).toBe(0)
    expect(start.getMinutes()).toBe(0)
    // 7 天后
    expect(end.getDate()).toBe(19)
  })

  it('parseIsoWeek rejects malformed input', () => {
    expect(() => parseIsoWeek('2026-42')).toThrow()
    expect(() => parseIsoWeek('2026-W99')).toThrow()
    expect(() => parseIsoWeek('foo')).toThrow()
  })
})

describe('generateWeekly on empty store', () => {
  it('emits a 4-section markdown + csv header only', () => {
    store.close()
    const art = generateWeekly(CURRENT_ISO_WEEK, tmpDbPath, { now: FIXED_NOW })
    // md 至少 4 个二级标题
    const h2 = (art.md.match(/^## /gm) ?? []).length
    expect(h2).toBeGreaterThanOrEqual(4)
    expect(art.md).toContain('# LIS 接入周报 · 2026-W42')
    expect(art.md).toContain('## 在接仪器清单')
    expect(art.md).toContain('## 步推进时间线')
    expect(art.md).toContain('## 厂商回复原文留底')
    expect(art.md).toContain('## ACK / NAK 统计')

    // csv 至少表头 + 0 数据行
    const csvLines = art.csv.split('\n').filter((l) => l.length > 0)
    expect(csvLines.length).toBe(1)
    expect(art.csv.startsWith('deviceId,vendor,targetLis,activeStepId')).toBe(true)
    expect(art.deviceCount).toBe(0)
    expect(art.snapshotCount).toBe(0)
    expect(art.replyCount).toBe(0)
  })
})

describe('generateWeekly with seeded data', () => {
  it('produces ≥ 40-line md and per-device csv rows', () => {
    const onboarding = new OnboardingRepo(store)

    // 2 设备
    onboarding.upsertOnboarding({
      deviceId: 'A-001',
      vendor: 'Roche',
      targetLis: 'LIS-CENTRAL',
      contact: '张工',
      activeStepId: 'study-reply',
      actor: 'engineer-zhang'
    })
    onboarding.upsertOnboarding({
      deviceId: 'B-002',
      vendor: 'Abbott',
      targetLis: 'LIS-CENTRAL',
      contact: null,
      activeStepId: 'register',
      actor: 'engineer-li'
    })

    // 5 步快照 — 时间全部落在 [weekStart, weekEnd) 内
    const { weekStart, weekEnd } = parseIsoWeek(CURRENT_ISO_WEEK)
    const t1 = weekStart + 3600_000 // 周一 01:00
    const t2 = weekStart + 86400_000 // 周二 00:00
    const t3 = weekStart + 2 * 86400_000
    const t4 = weekStart + 3 * 86400_000
    const t5 = weekEnd - 1 // 周日最后一刻
    onboarding.appendStepSnapshot({
      deviceId: 'A-001',
      stepId: 'register',
      beforeStateJson: null,
      afterStateJson: '{"step":"register"}',
      actor: 'engineer-zhang',
      at: t1
    })
    onboarding.appendStepSnapshot({
      deviceId: 'A-001',
      stepId: 'study-reply',
      beforeStateJson: '{"step":"register"}',
      afterStateJson: '{"step":"study-reply"}',
      actor: 'engineer-zhang',
      at: t2
    })
    onboarding.appendStepSnapshot({
      deviceId: 'B-002',
      stepId: 'register',
      beforeStateJson: null,
      afterStateJson: '{"step":"register"}',
      actor: 'engineer-li',
      at: t3
    })
    onboarding.appendStepSnapshot({
      deviceId: 'A-001',
      stepId: 'capture',
      beforeStateJson: '{"step":"study-reply"}',
      afterStateJson: '{"step":"capture"}',
      actor: 'engineer-zhang',
      at: t4
    })
    onboarding.appendStepSnapshot({
      deviceId: 'B-002',
      stepId: 'study-reply',
      beforeStateJson: '{"step":"register"}',
      afterStateJson: '{"step":"study-reply"}',
      actor: 'engineer-li',
      at: t5
    })

    // 3 厂商回复
    const ins = store.db.prepare(
      'INSERT INTO vendor_replies (device_id, step_id, reply_text, at) VALUES (?, ?, ?, ?)'
    )
    ins.run('A-001', 'study-reply', '请将 MSH-3 改为 LABCORP。', t2 + 1800_000)
    ins.run('B-002', 'register', '确认收到，待回 LIS 地址。', t3 + 600_000)
    ins.run('A-001', 'capture', 'ACK 上看到 AR，请检查 OBR-2。', t4 + 3600_000)

    // 关闭业务连接，让 generateWeekly 走自己的 readonly
    store.close()

    // MLLP stats provider：模拟 2 ack / 1 nak / 0 timeout
    const mllp = {
      fetchWeeklyStats: (_o: { weekStart: number; weekEnd: number }) => ({
        ack: 2,
        nak: 1,
        timeout: 0
      })
    }

    const art = generateWeekly(CURRENT_ISO_WEEK, tmpDbPath, {
      mllpStats: mllp,
      now: FIXED_NOW
    })

    expect(art.deviceCount).toBe(2)
    expect(art.snapshotCount).toBe(5)
    expect(art.replyCount).toBe(3)
    expect(art.ackCount).toBe(2)
    expect(art.nakCount).toBe(1)
    expect(art.timeoutCount).toBe(0)

    const mdLines = art.md.split('\n')
    expect(mdLines.length).toBeGreaterThanOrEqual(40)
    expect(art.md).toContain('## 在接仪器清单')
    expect(art.md).toContain('## 步推进时间线')
    expect(art.md).toContain('## 厂商回复原文留底')
    expect(art.md).toContain('## ACK / NAK 统计')
    // 厂商回复原文留底里要带 3 个 ### 子标题
    const h3 = (art.md.match(/^### \d+\. /gm) ?? []).length
    expect(h3).toBe(3)
    // ACK/NAK 表里数字
    expect(art.md).toMatch(/MLLP ACK 成功 \| 2/)
    expect(art.md).toMatch(/MLLP NAK 失败 \| 1/)

    // CSV 表头 + 2 行
    const csvLines = art.csv.split('\n').filter((l) => l.length > 0)
    expect(csvLines.length).toBe(3)
    expect(csvLines[0]).toContain('deviceId,vendor,targetLis')
    expect(csvLines[1]).toContain('A-001')
    expect(csvLines[2]).toContain('B-002')
  })

  it('filters out snapshots / replies outside the week', () => {
    const onboarding = new OnboardingRepo(store)
    onboarding.upsertOnboarding({
      deviceId: 'X-009',
      vendor: 'Siemens',
      targetLis: 'LIS-EDGE',
      activeStepId: 'register',
      actor: 'engineer-wang'
    })
    const { weekStart, weekEnd } = parseIsoWeek(CURRENT_ISO_WEEK)
    // 在上周
    const before = weekStart - 86400_000
    onboarding.appendStepSnapshot({
      deviceId: 'X-009',
      stepId: 'register',
      beforeStateJson: null,
      afterStateJson: '{"step":"register"}',
      actor: 'engineer-wang',
      at: before
    })
    // 在本周
    const inside = weekStart + 3600_000
    onboarding.appendStepSnapshot({
      deviceId: 'X-009',
      stepId: 'study-reply',
      beforeStateJson: '{"step":"register"}',
      afterStateJson: '{"step":"study-reply"}',
      actor: 'engineer-wang',
      at: inside
    })
    // 在下周
    const after = weekEnd + 3600_000
    onboarding.appendStepSnapshot({
      deviceId: 'X-009',
      stepId: 'capture',
      beforeStateJson: null,
      afterStateJson: '{"step":"capture"}',
      actor: 'engineer-wang',
      at: after
    })
    const ins = store.db.prepare(
      'INSERT INTO vendor_replies (device_id, step_id, reply_text, at) VALUES (?, ?, ?, ?)'
    )
    ins.run('X-009', 'study-reply', '上周的回复', before)
    ins.run('X-009', 'study-reply', '本周的回复', inside)

    store.close()

    const art = generateWeekly(CURRENT_ISO_WEEK, tmpDbPath, { now: FIXED_NOW })
    expect(art.snapshotCount).toBe(1)
    expect(art.replyCount).toBe(1)
  })
})

describe('writeWeeklyReport', () => {
  it('writes both .md and .csv with overwrite semantics', () => {
    const onboarding = new OnboardingRepo(store)
    onboarding.upsertOnboarding({
      deviceId: 'C-007',
      vendor: 'Mindray',
      targetLis: 'LIS-CORE',
      contact: '陈工',
      activeStepId: 'register',
      actor: 'engineer-chen'
    })
    store.close()
    const art = generateWeekly(CURRENT_ISO_WEEK, tmpDbPath, { now: FIXED_NOW })
    const out = writeWeeklyReport(art, tmpReportsDir)
    expect(out.mdPath).toContain('2026-W42.md')
    expect(out.csvPath).toContain('2026-W42.csv')
    expect(existsSync(out.mdPath)).toBe(true)
    expect(existsSync(out.csvPath)).toBe(true)
    const md = readFileSync(out.mdPath, 'utf-8')
    expect(md).toContain('# LIS 接入周报 · 2026-W42')
    const csv = readFileSync(out.csvPath, 'utf-8')
    expect(csv).toContain('C-007')
  })
})
