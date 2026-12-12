/**
 * prompts.ts — 4 场景 system prompt 模板 + response_format=json_schema 测试。
 *
 * 覆盖（与 Task 22 spec 对齐）：
 *  - 4 个 prompt key 齐全（studyReply / pcapAttribution / specDelta / nakFollowup）
 *  - 每条 system 长度 ≤ 2000 字符
 *  - 每条 system 含「You MUST NOT output diagnostic」字样（英文 spec 末尾固定段）
 *  - 每条 system 含「uncertainty」字段约定（结构体输出规范）
 *  - 4 套 responseSchema 都能被 ajv @^8 compile() 成功
 *  - 给一条合法样例输出，ajv 校验通过
 *  - 给一条缺失必填字段的输出，ajv 校验失败（反向断言）
 *  - getSystemPrompt / getResponseSchema / buildPromptBundle / PROMPTS 一致性
 *  - 未知 key 抛错（避免静默 fallback）
 *
 * 与 test_model_gateway.ts 共存：旧测试只断言"含不输出诊断/draft"（Chinese boundary），
 * 本测试只断言"含 MUST NOT output diagnostic / uncertainty"（English clause + JSON schema），
 * 互不冲突。
 */

import { describe, it, expect } from 'vitest'
import Ajv from 'ajv'

import {
  PROMPT_TEMPLATES,
  RESPONSE_SCHEMAS,
  PROMPTS,
  PROMPT_KEYS,
  getSystemPrompt,
  getResponseSchema,
  buildPromptBundle
} from '@/gateway/prompts.ts'

const EXPECTED_KEYS = ['studyReply', 'pcapAttribution', 'specDelta', 'nakFollowup'] as const

const ajv = new Ajv({ allErrors: true, strict: false })

describe('PROMPT_TEMPLATES 4 场景齐全', () => {
  it('key 集合与 spec 一致', () => {
    expect(Object.keys(PROMPT_TEMPLATES).sort()).toEqual([...EXPECTED_KEYS].sort())
  })

  it('PROMPTS / RESPONSE_SCHEMAS / PROMPT_KEYS 三者 key 集合一致', () => {
    expect(Object.keys(PROMPTS).sort()).toEqual([...EXPECTED_KEYS].sort())
    expect(Object.keys(RESPONSE_SCHEMAS).sort()).toEqual([...EXPECTED_KEYS].sort())
    expect([...PROMPT_KEYS].sort()).toEqual([...EXPECTED_KEYS].sort())
  })

  it('4 条 system 长度均 ≤ 2000 字符', () => {
    for (const k of EXPECTED_KEYS) {
      const tpl = PROMPT_TEMPLATES[k]
      expect(tpl.length, `${k} 长度 ${tpl.length} 超过 2000`).toBeLessThanOrEqual(2000)
    }
  })

  it('4 条 system 均含「MUST NOT output diagnostic」英文 spec 末尾固定段', () => {
    for (const k of EXPECTED_KEYS) {
      expect(
        PROMPT_TEMPLATES[k].includes('MUST NOT output diagnostic'),
        `${k} 缺英文 spec 末尾固定段`
      ).toBe(true)
    }
  })

  it('4 条 system 均显式提及「uncertainty」字段约定', () => {
    for (const k of EXPECTED_KEYS) {
      expect(
        PROMPT_TEMPLATES[k].includes('uncertainty'),
        `${k} 缺 uncertainty 字段约定`
      ).toBe(true)
    }
  })
})

describe('RESPONSE_SCHEMAS ajv 可解析并严格校验', () => {
  it('4 套 schema 都能被 ajv.compile() 成功', () => {
    for (const k of EXPECTED_KEYS) {
      const schema = RESPONSE_SCHEMAS[k]
      expect(() => ajv.compile(schema), `${k} schema ajv compile 失败`).not.toThrow()
    }
  })

  it('studyReply：合法样例校验通过', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.studyReply)
    const ok = validate({
      ackMsAvg: 245.3,
      commonNakCodes: ['100', '200'],
      summary: '本机近 7 天应答时延 245ms，NAK 错误码 100/200 各出现 3 次。'
    })
    expect(validate.errors).toBeNull()
    expect(ok).toBe(true)
  })

  it('pcapAttribution：合法样例校验通过', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.pcapAttribution)
    const ok = validate({
      keyField: 'OBR-4.1',
      evidence: 'msg-042 的 OBR-4.1=「血常规^1^」与规范期望「血常规」多出两个分隔段',
      hypothesis: 'dictionary'
    })
    expect(validate.errors).toBeNull()
    expect(ok).toBe(true)
  })

  it('specDelta：合法样例校验通过', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.specDelta)
    const ok = validate({
      deltas: [
        {
          field: 'MSH-9',
          baseline: 'ORU^R01',
          observed: 'ORU^R03',
          severity: 'blocker'
        }
      ]
    })
    expect(validate.errors).toBeNull()
    expect(ok).toBe(true)
  })

  it('nakFollowup：合法样例校验通过', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.nakFollowup)
    const ok = validate({
      steps: [
        { order: 1, ask: 'ERR-3 错误码 100 对应字典表哪一行？', rationale: '先确认字典表最新版本' },
        { order: 2, ask: '厂商资料是否提供 MSH-9 的可选编码清单？', rationale: '排掉流程层' }
      ]
    })
    expect(validate.errors).toBeNull()
    expect(ok).toBe(true)
  })

  it('studyReply：缺 summary → 校验失败', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.studyReply)
    const ok = validate({ ackMsAvg: 100, commonNakCodes: [] })
    expect(ok).toBe(false)
    expect(validate.errors).not.toBeNull()
    expect(validate.errors?.some((e) => e.keyword === 'required' && e.params.missingProperty === 'summary')).toBe(true)
  })

  it('specDelta：deltas 缺 severity → 校验失败', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.specDelta)
    const ok = validate({ deltas: [{ field: 'MSH-9', baseline: 'ORU^R01', observed: 'ORU^R03' }] })
    expect(ok).toBe(false)
    expect(validate.errors?.some((e) => e.keyword === 'required')).toBe(true)
  })

  it('nakFollowup：steps 为空数组 → 校验失败（minItems=1）', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.nakFollowup)
    const ok = validate({ steps: [] })
    expect(ok).toBe(false)
    expect(validate.errors?.some((e) => e.keyword === 'minItems')).toBe(true)
  })

  it('pcapAttribution：hypothesis 非法枚举 → 校验失败', () => {
    const validate = ajv.compile(RESPONSE_SCHEMAS.pcapAttribution)
    const ok = validate({ keyField: 'OBX-3.1', evidence: '...', hypothesis: 'network' as 'interface' })
    expect(ok).toBe(false)
    expect(validate.errors?.some((e) => e.keyword === 'enum')).toBe(true)
  })
})

describe('getSystemPrompt / getResponseSchema / buildPromptBundle', () => {
  it('getSystemPrompt 与 PROMPT_TEMPLATES 同 key 取同值', () => {
    for (const k of EXPECTED_KEYS) {
      expect(getSystemPrompt(k)).toBe(PROMPT_TEMPLATES[k])
    }
  })

  it('getResponseSchema 与 RESPONSE_SCHEMAS 同 key 取同值', () => {
    for (const k of EXPECTED_KEYS) {
      expect(getResponseSchema(k)).toBe(RESPONSE_SCHEMAS[k])
    }
  })

  it('buildPromptBundle 一行打包 system + responseSchema', () => {
    const bundle = buildPromptBundle('studyReply')
    expect(bundle.system).toBe(PROMPT_TEMPLATES.studyReply)
    expect(bundle.responseSchema).toBe(RESPONSE_SCHEMAS.studyReply)
    // 业务层塞进 ModelRequest.responseSchema，ModelGateway 会用 ajv 校验
    expect(() => ajv.compile(bundle.responseSchema)).not.toThrow()
  })

  it('PROMPTS[key] 与 buildPromptBundle(key) 完全一致', () => {
    for (const k of EXPECTED_KEYS) {
      expect(PROMPTS[k]).toEqual(buildPromptBundle(k))
    }
  })

  it('未知 key 抛错（getSystemPrompt）', () => {
    // @ts-expect-error 故意测运行时
    expect(() => getSystemPrompt('nope')).toThrow(/unknown prompt key/)
  })

  it('未知 key 抛错（getResponseSchema）', () => {
    // @ts-expect-error 故意测运行时
    expect(() => getResponseSchema('nope')).toThrow(/unknown prompt key/)
  })
})
