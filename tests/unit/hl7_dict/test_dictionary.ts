/**
 * HL7 v2 段位字典 + OBX 释义 单元测试 — Task 8
 *
 * 覆盖：
 *   1. loadDictionary 加载 assets/lis/{hl7v2-segments.json, field-glossary.json}
 *   2. lookup(dict, 'OBX', 5) 命中 OBX-5 字段定义，required=true
 *   3. lookup(dict, 'OBX', 999) 找不到返回 null
 *   4. lookup(dict, 'XXX', 1) 段位不存在返回 null
 *   5. lookupObxCode('GLU') 命中；'glu' 大小写不敏感
 *   6. lookupObxCode('UNKNOWN') 返回 null
 *   7. findMissingRequiredObxFields 检测 OBX-5/11 缺失
 *   8. obxFields ≥ 30（业务硬门槛）
 *   9. schema：每条 obxField 含 code/name/unit/referenceRange/glossaryZh
 *  10. schema：每条 OBX 字段定义含 id/name/type/required/length/comment
 *  11. extractObxCode 拆解 'GLU^葡萄糖^L' → 'GLU'
 *  12. deriveSegmentsPath 同级目录推导
 */

import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'

import {
  loadDictionary,
  lookup,
  lookupObxCode,
  lookupSegment,
  extractObxCode,
  findMissingRequiredObxFields,
  deriveSegmentsPath
} from '@/lis/dictionary.ts'

const HL7_DICT_PATH = resolve(process.cwd(), 'assets/lis/field-glossary.json')
const SEGMENTS_PATH = resolve(process.cwd(), 'assets/lis/hl7v2-segments.json')

describe('dictionary: loadDictionary', () => {
  it('加载 hl7v2-segments.json + field-glossary.json', () => {
    const dict = loadDictionary(HL7_DICT_PATH)
    expect(dict).toBeDefined()
    expect(dict.version).toContain('hl7v2')
    expect(dict.delimiters.field).toBe('|')
    expect(dict.delimiters.component).toBe('^')
    expect(dict.obxFields.length).toBeGreaterThanOrEqual(30)
    expect(dict.segments.length).toBeGreaterThanOrEqual(4)
  })

  it('deriveSegmentsPath 同级目录推导', () => {
    const derived = deriveSegmentsPath(HL7_DICT_PATH)
    expect(derived).toBe(SEGMENTS_PATH)
  })
})

describe('dictionary: lookup', () => {
  const dict = loadDictionary(HL7_DICT_PATH)

  it('OBX-5 命中且 required=true', () => {
    const f = lookup(dict, 'OBX', 5)
    expect(f).not.toBeNull()
    expect(f?.id).toBe('OBX-5')
    expect(f?.name).toBe('Observation Value')
    expect(f?.required).toBe(true)
  })

  it('OBX-3 命中且 required=true', () => {
    const f = lookup(dict, 'OBX', 3)
    expect(f?.required).toBe(true)
  })

  it('OBX-6 命中且 required=false（单位非必填）', () => {
    const f = lookup(dict, 'OBX', 6)
    expect(f?.required).toBe(false)
  })

  it('MSH-9 命中 message type', () => {
    const f = lookup(dict, 'MSH', 9)
    expect(f?.name).toBe('Message Type')
  })

  it('OBX-999 找不到返回 null', () => {
    const f = lookup(dict, 'OBX', 999)
    expect(f).toBeNull()
  })

  it('XXX-1 段位不存在返回 null', () => {
    const f = lookup(dict, 'XXX', 1)
    expect(f).toBeNull()
  })

  it('小写 obx-5 也能查（不区分大小写）', () => {
    const f = lookup(dict, 'obx', 5)
    expect(f?.id).toBe('OBX-5')
  })

  it('lookupSegment(OBX) 返回 OBX 段定义', () => {
    const seg = lookupSegment(dict, 'OBX')
    expect(seg?.id).toBe('OBX')
    expect(seg?.fields.length).toBeGreaterThanOrEqual(30)
  })
})

describe('dictionary: lookupObxCode', () => {
  const dict = loadDictionary(HL7_DICT_PATH)

  it('GLU 命中并返回中文名/单位/参考区间', () => {
    const e = lookupObxCode(dict, 'GLU')
    expect(e).not.toBeNull()
    expect(e?.name).toBe('葡萄糖')
    expect(e?.unit).toBe('mmol/L')
    expect(e?.referenceRange).toBe('3.9-6.1')
    expect(e?.glossaryZh.length).toBeGreaterThan(5)
  })

  it('小写 glu 也命中（大小写不敏感）', () => {
    const e = lookupObxCode(dict, 'glu')
    expect(e?.name).toBe('葡萄糖')
  })

  it('UNKNOWN 返回 null', () => {
    const e = lookupObxCode(dict, 'UNKNOWN_XYZ')
    expect(e).toBeNull()
  })
})

describe('dictionary: extractObxCode', () => {
  it('GLU^葡萄糖^L → GLU', () => {
    expect(extractObxCode('GLU^葡萄糖^L')).toBe('GLU')
  })
  it('空串 → 空', () => {
    expect(extractObxCode('')).toBe('')
  })
  it('无 ^ 分隔时整段返回', () => {
    expect(extractObxCode('WBC')).toBe('WBC')
  })
})

describe('dictionary: findMissingRequiredObxFields', () => {
  const dict = loadDictionary(HL7_DICT_PATH)

  it('OBX-5 缺值时返回 OBX-5 必填缺失', () => {
    const missing = findMissingRequiredObxFields(dict, {
      1: '1',
      2: 'NM',
      3: 'GLU^葡萄糖^L',
      5: '',
      11: 'F'
    })
    expect(missing.length).toBeGreaterThanOrEqual(1)
    expect(missing.some((m) => m.id === 'OBX-5')).toBe(true)
  })

  it('OBX-11 缺值时返回 OBX-11 必填缺失', () => {
    const missing = findMissingRequiredObxFields(dict, {
      1: '1',
      2: 'NM',
      3: 'GLU^葡萄糖^L',
      5: '5.5',
      11: ''
    })
    expect(missing.some((m) => m.id === 'OBX-11')).toBe(true)
  })

  it('全字段齐时返回空数组', () => {
    const missing = findMissingRequiredObxFields(dict, {
      1: '1',
      2: 'NM',
      3: 'GLU^葡萄糖^L',
      5: '5.5',
      11: 'F'
    })
    expect(missing.length).toBe(0)
  })
})

describe('dictionary: schema 校验', () => {
  const dict = loadDictionary(HL7_DICT_PATH)

  it('每条 obxField 含 code/name/unit/referenceRange/glossaryZh', () => {
    for (const f of dict.obxFields) {
      expect(f.code).toBeTruthy()
      expect(f.name).toBeTruthy()
      expect(typeof f.unit).toBe('string')
      expect(typeof f.referenceRange).toBe('string')
      expect(typeof f.glossaryZh).toBe('string')
      expect(f.glossaryZh.length).toBeGreaterThan(0)
    }
  })

  it('每条 OBX 字段定义含 id/name/type/required/length/comment', () => {
    const obx = lookupSegment(dict, 'OBX')
    expect(obx).not.toBeNull()
    for (const f of obx!.fields) {
      expect(f.id).toMatch(/^OBX-\d+$/)
      expect(f.name).toBeTruthy()
      expect(typeof f.type).toBe('string')
      expect(typeof f.required).toBe('boolean')
      expect(typeof f.length).toBe('number')
      expect(typeof f.comment).toBe('string')
    }
  })

  it('OBX 字段 ≥ 30', () => {
    const obx = lookupSegment(dict, 'OBX')
    expect(obx!.fields.length).toBeGreaterThanOrEqual(30)
  })
})
