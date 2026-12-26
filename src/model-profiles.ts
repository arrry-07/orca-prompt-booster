// Loads target-model prompt adaptation profiles from the shared Magpie SSOT file.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelMatchInfo, ModelProfilesSnapshot } from './protocol.ts'

export interface TargetModelProfile {
  id: string
  label: string
  doc: string
  enhancerRules: readonly string[]
  runtimeGuardrail: string
}

interface CompiledProfile extends TargetModelProfile {
  rawMatchPatterns: readonly string[]
  matchers: readonly RegExp[]
  explicitMatchers: readonly RegExp[]
}

export const DEFAULT_PROFILES_PATH = join(
  homedir(),
  '.config',
  'magpie',
  'library',
  'prompt-templates',
  'model-profiles',
  'profiles.json'
)

/**
 * Built-in baseline profiles synced with `model-prompt-profiles` (v2 · 9 concrete models).
 * Used automatically when no external `profiles.json` SSOT file is present on disk.
 */
export const BUILTIN_MODEL_PROFILES_DATA = [
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek-V4.1-Flash (1214)',
    doc: 'references/deepseek.md',
    match_patterns: [
      'deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?',
      'deepseek[-_\\s]*flash'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017))?|deepseek[-_\\s]*flash|deepseek)',
      '(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017))?|deepseek)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+deepseek(?:[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017))?)?\\b'
    ],
    runtime_guardrail: '[DeepSeek-V4.1-Flash Guardrail] 不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。信息够用就立刻调用工具执行；同一报错不原样重复，改用精准局部修改而非重写全文件。',
    enhancer_rules: [
      '目标模型是 DeepSeek-V4.1-Flash（含 1214 / 1017 迭代，CED 552B MoE 架构，1M 上下文 + 全局压缩 KV 缓存，经自反馈 RL 强化长程编码与工具调用）：保持目标直给、工具权限与文件范围明确，静态背景放前面以吃满前缀缓存，删除冗长人设客套和“请一步步深度思考/仔细推敲”等 CoT 催促语。',
      '优先使用零样本（Zero-Shot）清晰结构：一句话最终目标 + 精确目标文件范围 + 1/2/3 顺序执行步骤 + 明确校验命令，不凭空编造多余 few-shot 示例，也不要在思考过程外叠加互相冲突的死板格式框架。',
      '只要原草稿属于开发、排障、重构、分析或多步执行任务（非极简一句话事实问答），在改写稿末尾自然并入实测有效的执行节拍约束：“不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。”',
      '涉及改代码时明确要求最小局部替换（避免反复重写整文件）及完成后的真实校验方式，不写“全面优化/顺手重构”等开放口令。'
    ]
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    doc: 'references/gpt-codex.md',
    match_patterns: ['gpt[-_\\s]*6\\.3[-_\\s]*astra', '\\b6\\.3[-_\\s]*astra\\b'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:gpt[-_\\s]*6\\.3[-_\\s]*astra|6\\.3[-_\\s]*astra|\\bastra\\b)',
      '(?:gpt[-_\\s]*6\\.3[-_\\s]*astra|6\\.3[-_\\s]*astra|\\bastra\\b)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:gpt[-_\\s]*6\\.3[-_\\s]*astra|6\\.3[-_\\s]*astra|astra)\\b'
    ],
    runtime_guardrail: '[GPT-6.3 Astra Guardrail] 禁止猜测性 try/catch、静默兜底、无用兼容层及针对不可能内部状态的多余防御，错误必须带上下文显式失败；先读相关源码与近邻测试，做最小完整改动并核对 diff 与真实校验输出，问题彻底解决前不中途敷衍停手。',
    enhancer_rules: [
      '目标模型是 GPT-6.3 Astra（OpenAI GPT-6 旗舰复杂工程与独审主力，原生支持高自主长程与 Persistent）：按 OpenAI Codex 官方四段骨架组织（中文草稿用「目标 / 入口与上下文 / 约束 / 完成标准」，英文草稿用 Goal / Context / Constraints / Done When，避免中英混拼标题），绝不套用旧版 GPT-5 冗长脚手架，也不微操内部推理步骤。',
      '遵循 OpenAI 对 GPT-6.3 Astra 的“减负原则”：该型号对项目上下文与代码规范理解较强，去掉重复的格式说教和互相冲突的“必须/禁止”条款；复杂重构或跨服务排障可保留先规划后落手与分阶段收口口径。',
      '涉及代码实现、重构或排障时，明确补上反过度防御约束（禁止猜测性 try/catch、静默兜底、无用兼容层与不可能状态分支，错误带上下文显式失败）及彻底验证收口（跑指定测试并核对最终 diff）。',
      '若原草稿存在会影响对外可见行为的未决决策，补一句“遇影响外部行为的未决点先确认再改”。'
    ]
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    doc: 'references/gpt-codex.md',
    match_patterns: ['gpt[-_\\s]*6\\.2[-_\\s]*sol', '\\b6\\.2[-_\\s]*sol\\b'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:gpt[-_\\s]*6\\.2[-_\\s]*sol|6\\.2[-_\\s]*sol|\\bsol\\b)',
      '(?:gpt[-_\\s]*6\\.2[-_\\s]*sol|6\\.2[-_\\s]*sol|\\bsol\\b)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:gpt[-_\\s]*6\\.2[-_\\s]*sol|6\\.2[-_\\s]*sol|sol)\\b'
    ],
    runtime_guardrail: '[GPT-6.2 Sol Guardrail] 聚焦当前最小完整改动，禁止猜测性 try/catch、静默吞错与多余防御分支，错误显式带上下文；先读真实入口与近邻测试再改，跑完对应检查后简明报改动、结果与未测项。',
    enhancer_rules: [
      '目标模型是 GPT-6.2 Sol（OpenAI GPT-6 高效日常编码主力）：按 GPT-6.2 Sol / Codex 官方紧凑四要点（目标、文件入口与现状、约束、验收标准；标题跟随草稿语言，中文草稿用中文标题，不要混入英文标签）组织，绝不套用 GPT-5 系列规范或长篇脚手架。',
      '保持短平快、范围收敛：直接点清具体待改文件/模块入口、单一明确变更与最小验收命令，避免把跨服务大重构或开放探索混入单条指令。',
      '涉及代码改动时，简短附上反过度防御约束（禁猜测性 try/catch、静默吞错、死兼容层，错误带上下文显式失败），限定只做最小完整改动并在跑完检查后回报改动与未测项。'
    ]
  },
  {
    id: 'kimi-k3.2-flash',
    label: 'Kimi-K3.2-Flash',
    doc: 'references/kimi.md',
    match_patterns: ['kimi[-_\\s]*k?3[._-]2[-_\\s]*flash'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3\\.2[-_\\s]*flash)',
      '(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3\\.2[-_\\s]*flash)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+kimi[-_\\s]*k?3[._-]2[-_\\s]*flash\\b'
    ],
    runtime_guardrail: '[Kimi-K3.2-Flash Guardrail] 严格按指定长度与格式直接输出结果，禁止多余解释或客套铺垫；完整保留原文路径、数字、字段与否定条件，不编造未知项；涉及测试时只修复实现代码，严禁修改、跳过或删除已有测试。',
    enhancer_rules: [
      '目标模型是 Kimi-K3.2-Flash（Moonshot 高频低延迟执行型模型）：官方明确指出该型号在开放提示下倾向过度解释和输出客套废话，因此必须在改写稿中显式锁死输出长度、目标格式（JSON / Markdown / 简表）以及“只输出目标内容，不要多余解释和开场白”。',
      '将任务边界收窄为清晰、可独立核对的子步骤或字段清单，显式标出必须保留的字段、路径、专有名词和否定条件；不让低档 Flash 硬算密集精确数字。',
      '若涉及修 Bug、写代码或跑测试，显式加入防走捷径约束：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'kimi-k3.1-pro',
    label: 'Kimi-K3.1-Pro',
    doc: 'references/kimi.md',
    match_patterns: ['kimi[-_\\s]*k?3[._-]1[-_\\s]*pro'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3\\.1[-_\\s]*pro|kimi\\s*pro)',
      '(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3\\.1[-_\\s]*pro)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+kimi[-_\\s]*k?3[._-]1[-_\\s]*pro\\b'
    ],
    runtime_guardrail: '[Kimi-K3.1-Pro Guardrail] 按编号阶段推进并始终对齐总目标，不自行扩权或做未要求假设；涉及测试时只能修复实现代码，严禁修改、跳过或删除已有测试；保持前缀与上下文一致。',
    enhancer_rules: [
      '目标模型是 Kimi-K3.1-Pro（Moonshot 3T 级旗舰规划与长程推理模型，Preserved Thinking 常开）：适合高层架构分解、跨文件代码审查与多步规划，无需微操字数，但必须给出清晰总目标、各阶段可核对产出以及显式边界约束（明确要求“严格按阶段推进，不自行假设或擅自扩权改范围外代码”）。',
      '复杂多阶段任务按编号拆清阶段顺序、依赖关系与最终验收标准，避免单段塞入巨型无结构需求导致长链路中途偏离全局意图。',
      '若涉及修 Bug、重构或跑测试，显式加入防走捷径约束：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'minimax-m4',
    label: 'MiniMax-M4',
    doc: 'references/minimax-m4.md',
    match_patterns: ['minimax[-_\\s]*m4'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:minimax[-_\\s]*m4|minimax\\s*m4|\\bm4\\b)',
      '(?:minimax[-_\\s]*m4|minimax\\s*m4)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+minimax[-_\\s]*m4\\b'
    ],
    runtime_guardrail: '[MiniMax-M4 Guardrail] 多项问题逐条编号回应，不漏次要项；先出简短计划再给精准改动/结论与回归验证；显式核对跨文件调用方与上下游联动，按需精准读盘避免无目的扫读耗尽额度。',
    enhancer_rules: [
      '目标模型是 MiniMax-M4（2.74T/66B MoE，1M 上下文，常开交错思考 Always-On Reasoning，默认偏好较丰富的散文输出）：如果原草稿含多个问题或多项核查点，必须拆成独立换行与编号交付清单（防止同段漏答次要项），并显式声明所需输出形态（diff / 表格 / JSON / 编号清单）。',
      '替换“看看代码/帮我检查一下”等模糊动词为具体可验证动作；涉及跨文件重构或架构审查时，用 `---` 分隔大块背景与指令，显式点名需核对的上下游文件/调用方（弥补隐式跨文件盲区）。',
      '鼓励采用官方推荐的“两步法（简短结构计划 -> 改动或证据结论 + 回归检查）”并限定按需精准读盘、不无边界全仓扫读（防高强度循环快烧额度触发 429）。'
    ]
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    doc: 'references/gemini.md',
    match_patterns: ['gemini[-_\\s]*4[-_\\s]*neon', 'gemini[-_\\s]*neon', '\\b4[-_\\s]*neon\\b'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:gemini[-_\\s]*4[-_\\s]*neon|gemini[-_\\s]*neon|\\bneon\\b)',
      '(?:gemini[-_\\s]*4[-_\\s]*neon|gemini[-_\\s]*neon|\\bneon\\b)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:gemini[-_\\s]*4[-_\\s]*neon|gemini[-_\\s]*neon|neon)\\b'
    ],
    runtime_guardrail: '[Gemini 4 Neon Guardrail] 事实与源码证据优先于迎合，发现前提有误直接指出并给依据；优先按正向最小路径落盘并严守改动白名单；默认简洁直给，但要求完整方案或代码时不偷懒省略；同一报错连败 2 次立即换假设或汇报阻塞。',
    enhancer_rules: [
      '目标模型是 Gemini 4 Neon（规划、复杂多文件重构与深度评审主力，1M 统一窗口 + 95% 隐式前缀缓存，默认 high 档，已弃用 temperature/top_p/top_k）：采用“静前动后”顺序（稳定背景与边界在前，具体任务放末尾并加“基于以上材料……”过渡锚点），单篇统一用清晰 Markdown 或 1 层扁平 XML，绝不深层嵌套或混用。',
      '删掉冗长人设与 CoT 催促废话；把零散否定词尽量改写成清晰正向可执行指令，仅对高危红线保留禁止；绝不写已弃用的 temperature/top_p/top_k 要求。',
      '显式定好详略度：Neon 默认输出紧凑，若原草稿要完整方案、深度分析或完整实现，在末尾明确写“不摘要、不省略实现，按高信息密度完整展开”；日常任务则要求直给结论。',
      '涉及评审、架构或改代码时，融入“事实与源码证据优先于迎合，先核对真实文件再动手，严守改动白名单，同一报错连败 2 次立即换假设或汇报阻塞”。'
    ]
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    doc: 'references/gemini.md',
    match_patterns: ['gemini[-_\\s]*helium', '\\bhelium\\b'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:gemini[-_\\s]*helium|\\bhelium\\b)',
      '(?:gemini[-_\\s]*helium|\\bhelium\\b)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:gemini[-_\\s]*helium|helium)\\b'
    ],
    runtime_guardrail: '[Gemini Helium Guardrail] 聚焦明确范围快速落地，事实与源码证据优先于迎合；引用文件与行号必须来自真实工具输出、不估算；严守可改白名单，同一报错连败 2 次换假设或汇报阻塞。',
    enhancer_rules: [
      '目标模型是 Gemini Helium（高速高频编码、UI 落地、并行子代理与只读摸底主力，支持 minimal~xhigh，默认自动视频与 288 DPI PDF 视觉读图，已弃用 temperature/top_p/top_k）：保持任务单短平快、边界清晰、正向可执行，不塞冗长背景与 CoT 催促语。',
      '涉及只读摸底、源码定位或并行子任务时，明确要求事实带真实 `文件:行号`（来自工具输出、不估算）与紧凑输出上限；涉及多模态截图/UI/PDF 时明确指明各模态输入如何对应源码组件。',
      '涉及改代码或 UI 落地时，写清可改文件范围、视觉/功能验收方式，并保持“事实优先于迎合、同一报错连败 2 次换假设或停下汇报”。'
    ]
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    doc: 'references/gemini.md',
    match_patterns: ['gemini[-_\\s]*4[-_\\s]*carbon', 'gemini[-_\\s]*carbon', '\\b4[-_\\s]*carbon\\b'],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|用)\\s*(?:gemini[-_\\s]*4[-_\\s]*carbon|gemini[-_\\s]*carbon|\\bcarbon\\b)',
      '(?:gemini[-_\\s]*4[-_\\s]*carbon|gemini[-_\\s]*carbon|\\bcarbon\\b)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:gemini[-_\\s]*4[-_\\s]*carbon|gemini[-_\\s]*carbon|carbon)\\b'
    ],
    runtime_guardrail: '[Gemini 4 Carbon Guardrail] 面向高难长程攻关与安全/逻辑验证：先独立核实全部前提与源码证据，逐条检验根因假设并用确定性测试验证修复；不迎合错误前提，同一失败策略连败 2 次立即切换假设或汇报阻塞。',
    enhancer_rules: [
      '目标模型是 Gemini 4 Carbon（高难长程深度验证主力，默认 medium、最高 high，无 xhigh，已弃用 temperature/top_p/top_k）：采用“静前动后 + 尾部锚点”的清晰扁平结构，重点给足问题现象、已排除的失败假设、硬性不变式与确定性验证脚本。',
      '鼓励先定位根因并验证边界反例，再给出最小安全修复；在末尾显式要求完整证据链（文件:行号、复现/回归测试结果与残余风险），不省略关键推理依据。'
    ]
  }
] as const

let cachedPath = ''
let cachedMtimeMs = -1
let cachedProfiles: readonly CompiledProfile[] = []
let cachedLoaded = false

function compilePatterns(raw: unknown): RegExp[] {
  if (!Array.isArray(raw)) return []
  const out: RegExp[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item) continue
    try {
      out.push(new RegExp(item, 'i'))
    } catch {
      // Ignore invalid regex patterns so a manual typo never breaks prompt enhancement.
    }
  }
  return out
}

function normalizeProfiles(raw: unknown): CompiledProfile[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { profiles?: unknown }).profiles)) {
    return []
  }
  const rows = (raw as { profiles: unknown[] }).profiles
  const out: CompiledProfile[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue
    const rules = Array.isArray(rec.enhancer_rules)
      ? rec.enhancer_rules.filter((r): r is string => typeof r === 'string' && Boolean(r.trim()))
      : []
    if (rules.length === 0) continue
    const rawMatchPatterns = Array.isArray(rec.match_patterns)
      ? rec.match_patterns.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : []
    out.push({
      id: rec.id.trim(),
      label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
      doc: typeof rec.doc === 'string' ? rec.doc.trim() : '',
      rawMatchPatterns,
      matchers: compilePatterns(rawMatchPatterns),
      explicitMatchers: compilePatterns(rec.explicit_draft_patterns),
      enhancerRules: rules,
      runtimeGuardrail: typeof rec.runtime_guardrail === 'string' ? rec.runtime_guardrail.trim() : ''
    })
  }
  return out
}

const BUILTIN_COMPILED: readonly CompiledProfile[] = normalizeProfiles({ profiles: BUILTIN_MODEL_PROFILES_DATA })

export function resolveProfilesPath(customPath?: string): string {
  const custom = typeof customPath === 'string' ? customPath.trim() : ''
  if (custom) return custom
  return process.env.MODEL_PROMPT_PROFILES || process.env.MAGPIE_MODEL_PROFILES || DEFAULT_PROFILES_PATH
}

function loadCatalog(customPath?: string): {
  path: string
  loaded: boolean
  source: 'ssot' | 'builtin'
  profiles: readonly CompiledProfile[]
} {
  const filePath = resolveProfilesPath(customPath)
  try {
    const stat = statSync(filePath)
    if (filePath === cachedPath && stat.mtimeMs === cachedMtimeMs && cachedLoaded) {
      return { path: filePath, loaded: true, source: 'ssot', profiles: cachedProfiles }
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const normalized = normalizeProfiles(parsed)
    if (normalized.length > 0) {
      cachedPath = filePath
      cachedMtimeMs = stat.mtimeMs
      cachedProfiles = normalized
      cachedLoaded = true
      return { path: filePath, loaded: true, source: 'ssot', profiles: cachedProfiles }
    }
  } catch {
    // External SSOT file is optional; fall back transparently to built-in profiles.
  }
  return { path: filePath, loaded: BUILTIN_COMPILED.length > 0, source: 'builtin', profiles: BUILTIN_COMPILED }
}

export function loadModelProfiles(filePath?: string): readonly CompiledProfile[] {
  return loadCatalog(filePath).profiles
}

export function summarizeModelProfiles(customPath?: string): ModelProfilesSnapshot {
  const { path, loaded, source, profiles } = loadCatalog(customPath)
  return {
    path,
    loaded,
    source,
    profiles: profiles.map((p) => ({
      id: p.id,
      label: p.label,
      doc: p.doc,
      ruleCount: p.enhancerRules.length,
      matchPatterns: [...p.rawMatchPatterns]
    }))
  }
}

function toPublic(profile: CompiledProfile): TargetModelProfile {
  return {
    id: profile.id,
    label: profile.label,
    doc: profile.doc,
    enhancerRules: profile.enhancerRules,
    runtimeGuardrail: profile.runtimeGuardrail
  }
}

/**
 * Matches a target-model profile directly from explicit draft mention or detected composer label.
 */
export function matchTargetModelProfile(
  targetModel?: string,
  draft?: string,
  profiles: readonly CompiledProfile[] = loadModelProfiles()
): TargetModelProfile | null {
  const resolved = resolveTargetModelProfile({
    targetModel,
    draft,
    targetAdaptation: 'auto',
    unmatchedFallback: 'generic',
    profiles
  })
  return resolved.profile
}

/**
 * Full target-model resolution with explicit mode, forced override, and unmatched fallback.
 * Priority when `targetAdaptation === 'auto'`:
 *   1. Explicit target model mentioned in `draft` (e.g. "给 DeepSeek 优化…")
 *   2. Active target model label read from Orca composer (e.g. "Gemini Neon 高, Antigravity")
 *   3. Configured `unmatchedFallback` profile (or `null` for `'generic'`)
 */
export function resolveTargetModelProfile(options: {
  targetModel?: string
  draft?: string
  targetAdaptation?: string
  unmatchedFallback?: string
  profilesPath?: string
  profiles?: readonly CompiledProfile[]
}): { profile: TargetModelProfile | null; info: ModelMatchInfo } {
  const detectedLabel = typeof options.targetModel === 'string' ? options.targetModel.trim() : ''
  const mode = (options.targetAdaptation || 'auto').trim()
  const fallback = (options.unmatchedFallback || 'generic').trim()

  if (mode === 'off') {
    return {
      profile: null,
      info: { detectedLabel, profileId: null, profileLabel: null, reason: 'disabled' }
    }
  }

  const profiles = options.profiles ?? loadModelProfiles(options.profilesPath)

  if (mode !== 'auto') {
    const forced = profiles.find((p) => p.id === mode)
    if (forced) {
      return {
        profile: toPublic(forced),
        info: { detectedLabel, profileId: forced.id, profileLabel: forced.label, reason: 'forced' }
      }
    }
  }

  const text = typeof options.draft === 'string' ? options.draft : ''
  if (text) {
    for (const profile of profiles) {
      if (profile.explicitMatchers.some((re) => re.test(text))) {
        return {
          profile: toPublic(profile),
          info: { detectedLabel, profileId: profile.id, profileLabel: profile.label, reason: 'explicit-draft' }
        }
      }
    }
  }

  if (detectedLabel) {
    for (const profile of profiles) {
      if (profile.matchers.some((re) => re.test(detectedLabel))) {
        return {
          profile: toPublic(profile),
          info: { detectedLabel, profileId: profile.id, profileLabel: profile.label, reason: 'detected-model' }
        }
      }
    }
  }

  if (fallback && fallback !== 'generic') {
    const fallbackProfile = profiles.find((p) => p.id === fallback)
    if (fallbackProfile) {
      return {
        profile: toPublic(fallbackProfile),
        info: { detectedLabel, profileId: fallbackProfile.id, profileLabel: fallbackProfile.label, reason: 'fallback' }
      }
    }
  }

  return {
    profile: null,
    info: { detectedLabel, profileId: null, profileLabel: null, reason: 'unmatched' }
  }
}
