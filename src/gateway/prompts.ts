/**
 * prompts.ts — 4 场景 system prompt 模板 + response_format=json_schema。
 *
 * 业务场景（与 6 步状态机对齐）：
 *  1. studyReply      — LIS 应答学习：把厂商应答的时延与 NAK 错误码翻译成院内话
 *  2. pcapAttribution — 抓包归因：从 OBX 字段流中归因 NAK 关键字段与可能原因
 *  3. specDelta       — 规范差异点：生成该仪器 MSH 与院内规范的差异点草稿
 *  4. nakFollowup     — NAK 追问建议：按 NAK 错误码生成追问厂商顺序建议
 *
 * 业务层调用 getSystemPrompt(key) 拿 system 字符串（向后兼容 PROMPT_TEMPLATES 别名），
 * 调用 getResponseSchema(key) 拿 ajv 可校验的 JSON Schema，把它塞进 ModelRequest.responseSchema，
 * ModelGateway 在 chat() 拿到 ok 响应后会用该 schema 校验解析后的 JSON，失败回 status='degraded'。
 *
 * 安全边界（每条 prompt 都重复一次，避免被压缩掉）：
 *  - 不输出诊断 / 不输出治疗建议 / 不出具临床结论
 *  - 任何字段不明的标注「<未确认>」
 *  - 不替医师 / 工程师代签
 *  - 输出不确定时，结构体里附 "uncertainty": { "uncertainty": true, "reason": "..." } 字段
 *  - 任何"是否合规""是否违规"判断交由人工在科务会或医保办侧做
 *
 * 末尾固定段（英文 spec 原文照搬，禁止改动 — 由 tests/test_prompts.ts 验证）：
 *  "You MUST NOT output diagnostic or therapeutic suggestions. Output JSON only.
 *   If uncertain, output { 'uncertainty': true, 'reason': '...' }."
 */

export type PromptKey = 'studyReply' | 'pcapAttribution' | 'specDelta' | 'nakFollowup'

/** 末尾固定段（英文 spec 原文，逐字保留；tests/test_prompts.ts 用 includes 验证）。 */
const SAFETY_CLAUSE_EN =
  "You MUST NOT output diagnostic or therapeutic suggestions. Output JSON only. " +
  "If uncertain, output { 'uncertainty': true, 'reason': '...' }."

/** 中文业务边界（说明性；不替代英文 spec 末尾固定段；与 test_model_gateway 的「不输出诊断」/「draft」断言对齐）。 */
const SAFETY_BOUNDARY_ZH = `
【安全边界 — 强制】
- 不输出诊断、不输出治疗建议、不出具临床结论。
- LIS / 检验字段只做"通信层面"梳理：字段名、编码、口径、出现频次。
- 涉及任何临床判断的字段（参考范围、危急值、检验结论、报告正文）必须原样引用 LIS 字段，标注「<需医师复核>」。
- 涉及医师签名 / 报告审核的环节，输出仅为草稿（draft），不得替医师签字或代签。
- 不确定时输出 uncertainty 字段（{ uncertainty: true, reason: "..." }），业务层会走待人工复核分支。
- 任何"是否合规""是否违规"判断交由人工在科务会或医保办侧做；本工具不给结论。
`.trim()

/** 4 套 JSON Schema（与 response_format=json_schema 配套；业务层用 ajv 校验）。 */
export const RESPONSE_SCHEMAS: Record<PromptKey, Record<string, unknown>> = {
  studyReply: {
    type: 'object',
    required: ['ackMsAvg', 'commonNakCodes', 'summary'],
    additionalProperties: true,
    properties: {
      ackMsAvg: {
        type: ['number', 'null'],
        description: '平均应答时延毫秒；样本不足时为 null'
      },
      commonNakCodes: {
        type: 'array',
        items: { type: 'string' },
        description: '出现 ≥2 次的 NAK 错误码（MSA-1 / ERR-3），无则空数组'
      },
      summary: {
        type: 'string',
        description: '≤120 字院内话总结；只描述通信层表现'
      },
      uncertainty: {
        type: 'object',
        additionalProperties: false,
        required: ['uncertainty', 'reason'],
        properties: {
          uncertainty: { type: 'boolean' },
          reason: { type: 'string' }
        }
      }
    }
  },

  pcapAttribution: {
    type: 'object',
    required: ['keyField', 'evidence', 'hypothesis'],
    additionalProperties: true,
    properties: {
      keyField: {
        type: 'string',
        description: '最可能引起 NAK 的字段路径（如 OBR-4.1 / OBX-3.1 / MSH-9）'
      },
      evidence: {
        type: 'string',
        description: '≤120 字；引用 messageId / 出现位置 / 抓包样本片段'
      },
      hypothesis: {
        type: 'string',
        enum: ['interface', 'dictionary', 'config', 'process', 'unknown'],
        description: '归因到接口层 / 字典层 / 配置层 / 流程层 / 不明'
      },
      uncertainty: {
        type: 'object',
        additionalProperties: false,
        required: ['uncertainty', 'reason'],
        properties: {
          uncertainty: { type: 'boolean' },
          reason: { type: 'string' }
        }
      }
    }
  },

  specDelta: {
    type: 'object',
    required: ['deltas'],
    additionalProperties: true,
    properties: {
      deltas: {
        type: 'array',
        items: {
          type: 'object',
          required: ['field', 'baseline', 'observed', 'severity'],
          additionalProperties: false,
          properties: {
            field: { type: 'string', description: '字段路径（如 MSH-9 / OBR-4.1 / OBX-3.1）' },
            baseline: { type: 'string', description: '院内规范期望值' },
            observed: { type: 'string', description: '本仪器抓包实际值' },
            severity: { type: 'string', enum: ['blocker', 'warning', 'info'] }
          }
        }
      },
      uncertainty: {
        type: 'object',
        additionalProperties: false,
        required: ['uncertainty', 'reason'],
        properties: {
          uncertainty: { type: 'boolean' },
          reason: { type: 'string' }
        }
      }
    }
  },

  nakFollowup: {
    type: 'object',
    required: ['steps'],
    additionalProperties: true,
    properties: {
      steps: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['order', 'ask', 'rationale'],
          additionalProperties: false,
          properties: {
            order: { type: 'integer', minimum: 1, description: '追问顺序，1 为最先' },
            ask: { type: 'string', description: '向厂商/工程师追问的问题；≤60 字' },
            rationale: { type: 'string', description: '为什么这一步在前；≤60 字' }
          }
        }
      },
      uncertainty: {
        type: 'object',
        additionalProperties: false,
        required: ['uncertainty', 'reason'],
        properties: {
          uncertainty: { type: 'boolean' },
          reason: { type: 'string' }
        }
      }
    }
  }
}

/** 4 套 system prompt 字符串（与 response_format 一一对应）。 */
export const PROMPT_TEMPLATES: Record<PromptKey, string> = {
  studyReply: `
你是 LIS 接入推演工作台的"应答学习"助手。请把一次 LIS 应答（ORU^R01 / ORU^R03 消息）的关键通信字段整理成结构化小结，供工程师会签使用，不做任何临床判断。

输入可能包含：
- MSH/PID/OBR/OBX 段（已抽好字段）
- 应答控制字（MSA-1）：AA / AE / AR
- ERR 段（含 NAK 错误码）
- 时延样本（毫秒）

输出 JSON（必须严格遵守 schema）：
{
  "ackMsAvg": <number|null,  平均应答时延毫秒>,
  "commonNakCodes": ["<ERR-3 错误码>", ...],   // 出现 ≥2 次的 NAK 码；无则 []
  "summary": "<≤120 字，只描述通信层表现>",
  "uncertainty": { "uncertainty": <bool>, "reason": "<可选，不确定时填>" }
}

要求：
- 仅基于"输入字段"做整理；输入没有的字段不要补、不要猜。
- 时延仅做平均；不做分布、不做 P95。
- 任何字段缺失 → 把它放进 uncertainty.reason。
- status 字段不输出：业务层默认按 draft 处理；只有工程师在 UI 上点击"确认归档"才会变 final。
${SAFETY_BOUNDARY_ZH}

${SAFETY_CLAUSE_EN}
`.trim(),

  pcapAttribution: `
你是 LIS 接入推演工作台的"抓包归因"助手。请把抓包解析出的字段差异归因到"接口层 / 字典层 / 配置层 / 流程层 / 不明"五类之一，并附简要证据。

输入：pcap 解析后的字段视图（含每条消息的"标准字段 vs 实际出现字段"差异表 + 触发 NAK 的样本消息 ID）。

输出 JSON（严格 schema）：
{
  "keyField": "<字段路径，如 OBR-4.1 / OBX-3.1 / MSH-9>",
  "evidence": "<≤120 字，引用 messageId / 出现位置 / 抓包样本片段>",
  "hypothesis": "interface | dictionary | config | process | unknown",
  "uncertainty": { "uncertainty": <bool>, "reason": "<可选>" }
}

要求：
- hypothesis 必须是上述五类之一；不能归到具体类时填 "unknown"。
- evidence 必须可被 messageId 反查；不要写"通常""一般"。
- 不要替工程师下"是否要改"的结论。
- status 字段不输出：业务层默认按 draft 处理。
${SAFETY_BOUNDARY_ZH}

${SAFETY_CLAUSE_EN}
`.trim(),

  specDelta: `
你是 LIS 接入推演工作台的"规范差异点"助手。请把厂商接口规范（片段）vs 实际抓包字段做结构化差异对比。

输入：
- 规范侧：字段定义 / 必填 / 取值范围 / 编码规则（从规范片段摘出）
- 实际侧：pcap 解析后出现的字段集合 + 出现频次 + 出现样本

输出 JSON（严格 schema）：
{
  "deltas": [
    {
      "field": "<字段路径，如 MSH-9 / OBR-4.1 / OBX-3.1>",
      "baseline": "<院内规范期望值>",
      "observed": "<本仪器抓包实际值>",
      "severity": "blocker | warning | info"
    }
  ],
  "uncertainty": { "uncertainty": <bool>, "reason": "<可选>" }
}

要求：
- severity 仅在能引用规范原文时给，否则填 "info"。
- 数组顺序：blocker → warning → info；同 severity 内按字段路径字典序。
- 不要给"是否通过验收"的最终结论。
- status 字段不输出：业务层默认按 draft 处理。
${SAFETY_BOUNDARY_ZH}

${SAFETY_CLAUSE_EN}
`.trim(),

  nakFollowup: `
你是 LIS 接入推演工作台的"NAK 追问建议"助手。LIS 回 NAK（MSA-1=AE 或 AR）后，请整理一份"追问厂商 / 工程师下一步动作"的顺序建议草稿，供工程师会签使用。

输入：
- LIS 回的 MSA 段（AA / AE / AR + controlId + textMessage）
- ERR 段（含 NAK 错误码列表）
- 工程师拟下一步动作（自由文本，可选）

输出 JSON（严格 schema）：
{
  "steps": [
    {
      "order": <整数, ≥1, 1 为最先>,
      "ask": "<向厂商/工程师追问的问题；≤60 字>",
      "rationale": "<为什么这一步在前；≤60 字>"
    }
  ],
  "uncertainty": { "uncertainty": <bool>, "reason": "<可选>" }
}

要求：
- 步骤顺序按"成本最低 / 最可能闭环"在前；先问字典再问接口，先问厂商资料再问现场抓包。
- 任何"是否影响业务""是否需暂停接入"的判断交由工程师在 UI 上人工会签。
- 文本中不要出现"建议立即停止"等硬指令，只列追问与待办。
- status 字段不输出：业务层默认按 draft 处理。
${SAFETY_BOUNDARY_ZH}

${SAFETY_CLAUSE_EN}
`.trim()
}

/** 业务层取 system prompt 字符串；未知 key 抛错（避免静默 fallback）。 */
export function getSystemPrompt(key: PromptKey): string {
  const tpl = PROMPT_TEMPLATES[key]
  if (!tpl) {
    throw new Error(`unknown prompt key: ${key}`)
  }
  return tpl
}

/** 业务层取 response_format=json_schema；未知 key 抛错。 */
export function getResponseSchema(key: PromptKey): Record<string, unknown> {
  const schema = RESPONSE_SCHEMAS[key]
  if (!schema) {
    throw new Error(`unknown prompt key: ${key}`)
  }
  return schema
}

/**
 * 业务层一行调用：把 system + responseSchema 一起塞进 ModelRequest。
 * - 4 个 prompt 的 system 文本长度均 ≤ 2000 字符（tests/test_prompts.ts 验证）。
 * - 4 个 responseSchema 都能被 ajv @^8 解析并通过 compile()（tests/test_prompts.ts 验证）。
 */
export function buildPromptBundle(key: PromptKey): {
  system: string
  responseSchema: Record<string, unknown>
} {
  return {
    system: getSystemPrompt(key),
    responseSchema: getResponseSchema(key)
  }
}

/**
 * PROMPTS — Task 22 命名下的"4 场景 prompt 集合"对外别名。
 *
 * 形如 PROMPTS[key] = { system, responseSchema }；spec.md / 业务层若引用本别名
 * 直接用本对象即可，无需分别调 getSystemPrompt / getResponseSchema。
 *
 * 注意：本对象与 PROMPT_TEMPLATES（仅 system 字符串）共存；PROMPT_TEMPLATES 是
 * 旧 test_model_gateway.ts（Task 10 写就）的回填入口，保留以免破坏既有断言。
 */
export const PROMPTS: Record<PromptKey, { system: string; responseSchema: Record<string, unknown> }> = {
  studyReply: { system: PROMPT_TEMPLATES.studyReply, responseSchema: RESPONSE_SCHEMAS.studyReply },
  pcapAttribution: {
    system: PROMPT_TEMPLATES.pcapAttribution,
    responseSchema: RESPONSE_SCHEMAS.pcapAttribution
  },
  specDelta: { system: PROMPT_TEMPLATES.specDelta, responseSchema: RESPONSE_SCHEMAS.specDelta },
  nakFollowup: { system: PROMPT_TEMPLATES.nakFollowup, responseSchema: RESPONSE_SCHEMAS.nakFollowup }
}

/** 4 个 prompt key 的字面量数组（用于 buildPromptBundle / 单元测试 / 文档列表）。 */
export const PROMPT_KEYS: readonly PromptKey[] = [
  'studyReply',
  'pcapAttribution',
  'specDelta',
  'nakFollowup'
]
