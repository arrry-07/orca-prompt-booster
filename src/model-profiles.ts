// Loads target-model prompt adaptation profiles from the shared Magpie SSOT file or built-in defaults.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelMatchInfo, ModelProfilesSnapshot } from './protocol.ts'

export const SYNCED_PROFILES_UPDATED = '2026-12-26'

const MAX_PROFILES_FILE_BYTES = 256 * 1024
const MAX_PROFILES = 64
const MAX_PATTERNS_PER_PROFILE = 16
const MAX_PATTERN_CHARS = 300
const MAX_RULES_PER_LIST = 12
const MAX_RULE_CHARS = 600
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*]/
const UNC_PATH_RE = /^(\\\\|\/\/)/
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/

export interface TargetModelProfile {
  id: string
  label: string
  doc: string
  styleRules: readonly string[]
  styleRulesZh: readonly string[]
  guardrailRules: readonly string[]
  guardrailRulesZh: readonly string[]
  /** Combined rules (style + guardrail) for backward compatibility. */
  enhancerRules: readonly string[]
  runtimeGuardrail: string
  runtimeGuardrailZh: string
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
 * Built-in baseline profiles synced verbatim with `model-prompt-profiles` (v3 · 9 concrete models, 2026-12-26).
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
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[DeepSeek-V4.1-Flash Guardrail] Do not overthink, hesitate, wait idly, or spin in loops. Set clear targets and complete them sequentially. Inspect your work, fix anything that looks wrong, and measure against the rest of the project once complete. Invoke tools as soon as context is sufficient; never repeat a failing edit verbatim—use targeted local replacements instead of full-file rewrites.',
    runtime_guardrail_zh: '[DeepSeek-V4.1-Flash 行为护栏] 不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。信息够用就立刻调用工具执行；同一报错不原样重复，改用精准局部修改而非重写全文件。',
    style_rules: [
      'Target model: DeepSeek-V4.1-Flash (1214/1017, 552B MoE CED, 1M context with Global KV cache). Keep goals direct, place static background before the concrete task to maximize prefix caching, and strip verbose personas or CoT coaxing phrases (\'think deeply step by step\', \'carefully weigh every possibility\').',
      'Prefer a clean Zero-Shot structure: one-sentence goal + exact file scope + clear sequential steps (when restructuring is allowed or the draft is multi-step) + explicit verification criteria; do not invent unnecessary few-shot examples or conflicting formatting templates.',
      'If the draft requests JSON output, keep the literal word \'json\' and an explicit field schema in the rewritten prompt.',
      'For code edits, prefer minimal local replacements over full-file rewrites and replace vague \'optimize/refactor everything\' wording with bounded targets.'
    ],
    style_rules_zh: [
      '目标模型是 DeepSeek-V4.1-Flash（含 1214/1017 迭代，552B MoE CED + 1M 全局压缩 KV 缓存）：保持目标直给，静态背景前置以吃满前缀缓存，删除冗长人设客套和“请一步步深度思考/仔细推敲”等 CoT 催促语。',
      '优先采用零样本（Zero-Shot）清晰结构：一句话最终目标 + 精确文件范围 + 顺序执行步骤（在允许重排或原草稿为多步任务时）+ 明确校验口径，不凭空编造多余 few-shot 示例或冲突格式框。',
      '若原草稿要求 JSON 输出，确保改写稿中显式包含 `json` 字样与明确字段模板。',
      '涉及改代码时明确要求最小局部替换（避免反复重写整文件），将“全面优化/顺手重构”等开放口令收敛为有界目标。'
    ],
    guardrail_rules: [
      'For multi-step coding, debugging, refactoring, or analysis drafts (not one-line factual Q&A), naturally append this empirically effective anti-overthinking pacing directive in the draft\'s language: English — \'Do not overthink, hesitate, wait idly, or spin in loops. Set clear targets and complete them sequentially. Check your work, fix anything that looks wrong, and measure against the rest of the project once complete.\' / Chinese — \'不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。\''
    ],
    guardrail_rules_zh: [
      '只要原草稿属于开发、排障、重构、分析或多步执行任务（非极简一句话事实问答），按草稿语言自然并入实测有效的执行节拍约束（中文用：“不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。”；英文用对应简洁英文版）。'
    ]
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    doc: 'references/gpt-codex.md',
    match_patterns: [
      'gpt[-_\\s]*6[._-]3[-_\\s]*astra',
      '\\b6[._-]3[-_\\s]*astra\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra|\\bastra\\b(?!\\s*(?:db|database|数据库|linux|theme|主题)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*astra(?!\\s*(?:db|database|数据库|linux|theme|主题))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[GPT-6.3 Astra Guardrail] Avoid speculative try/catch blocks, silent fallbacks, dead compatibility shims, and defensive branches for impossible internal states—errors must fail loudly with context. Read relevant source and nearby tests first, make minimal complete edits, verify final diff and real check outputs, and finish thoroughly before stopping.',
    runtime_guardrail_zh: '[GPT-6.3 Astra 行为护栏] 禁止猜测性 try/catch、静默兜底、无用兼容层及针对不可能内部状态的多余防御，错误必须带上下文显式失败；先读相关源码与近邻测试，做最小完整改动并核对 diff 与真实校验输出，问题彻底解决前不中途敷衍停手。',
    style_rules: [
      'Target model: GPT-6.3 Astra (complex engineering & persistent execution). When layout reorganization is allowed or the draft is complex, organize into the Codex 4-part skeleton in the draft\'s own language (Goal / Context / Constraints / Done When for English; 目标 / 入口与上下文 / 约束 / 完成标准 for Chinese—never mix bilingual headings). Never apply bloated legacy GPT-5 scaffolding or micromanage internal reasoning.',
      'Follow the streamlining principle: GPT-6.3 Astra understands repository conventions strongly, so remove repetitive style lectures and conflicting MUST/NEVER rules while preserving plan-first or staged-closure phrasing for complex cross-module refactors.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.3 Astra（复杂工程与持久化执行）：在允许结构重排或原草稿较复杂时，按 OpenAI Codex 四段骨架组织（中文草稿用「目标 / 入口与上下文 / 约束 / 完成标准」，英文草稿用 Goal / Context / Constraints / Done When，不中英混拼标题）；绝不套用旧版 GPT-5 冗长脚手架，也不微操内部推理步骤。',
      '遵循减负原则：去掉重复的编码格式说教和互相冲突的“必须/禁止”条款；复杂跨模块重构可保留先规划后落手与分阶段收口口径。'
    ],
    guardrail_rules: [
      'For code implementation, refactoring, or debugging drafts, include a concise anti-over-defensive guardrail (no speculative try/catch, silent fallbacks, dead compatibility shims, or impossible-state branches; errors fail loudly with context) and thorough verification closure (run existing relevant checks and inspect the final diff).',
      'If the draft involves undecided choices that affect externally visible behavior, add one short line: confirm externally visible behavioral ambiguities before editing.'
    ],
    guardrail_rules_zh: [
      '涉及代码实现、重构或排障时，自然补上反过度防御约束（禁止猜测性 try/catch、静默兜底、无用兼容层与不可能状态分支，错误带上下文显式失败）及彻底验证收口（跑相关检查并核对最终 diff）。',
      '若原草稿存在会影响对外可见行为的未决决策，补一句“遇影响外部行为的未决点先确认再改”。'
    ]
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    doc: 'references/gpt-codex.md',
    match_patterns: [
      'gpt[-_\\s]*6[._-]2[-_\\s]*sol',
      '\\b6[._-]2[-_\\s]*sol\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol|\\bsol\\b(?!\\s*(?:wallet|token|coin|chain|contract|钱包|代币|合约|链)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*sol(?!\\s*(?:wallet|token|coin|chain|contract|钱包|代币|合约|链))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[GPT-6.2 Sol Guardrail] Stay focused on the minimal complete edit. No speculative try/catch, silent error swallowing, or redundant defensive branches—errors must fail loudly with context. Read real entry files and nearby tests first, run relevant checks, and briefly report changes, results, and untested scope.',
    runtime_guardrail_zh: '[GPT-6.2 Sol 行为护栏] 聚焦当前最小完整改动，禁止猜测性 try/catch、静默吞错与多余防御分支，错误显式带上下文；先读真实入口与近邻测试再改，跑完对应检查后简明报改动、结果与未测项。',
    style_rules: [
      'Target model: GPT-6.2 Sol (fast focused edits). Keep prompts compact and tightly scoped around the 4 Codex points (goal, exact file/module entry, constraints, acceptance criteria) with headings matching the draft\'s own language (never mix English labels into Chinese drafts, and never apply legacy GPT-5 boilerplate).',
      'Avoid bloating single-module tasks with wide exploratory background or cross-service refactoring scope.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.2 Sol（高效单模块修改）：保持短平快、范围收敛，围绕四个要点（目标、文件入口与现状、约束、验收标准；标题跟随草稿语言，中文草稿用中文标题，绝不套用 GPT-5 规范）清晰表达。',
      '直接点清具体待改文件/模块入口与单一明确目标，不把跨服务大重构或开放探索混入单条指令。'
    ],
    guardrail_rules: [
      'For code edit drafts, add a brief anti-over-defensive guardrail (no speculative try/catch, silent swallowing, or dead shims; fail loudly with context) and ask to report changes and any untested checks after finishing.'
    ],
    guardrail_rules_zh: [
      '涉及代码改动时，简短附上反过度防御约束（禁猜测性 try/catch、静默吞错、死兼容层，错误带上下文显式失败），限定只做最小完整改动并在完成后回报改动与未测项。'
    ]
  },
  {
    id: 'kimi-k3.2-flash',
    label: 'Kimi-K3.2-Flash',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]2[-_\\s]*flash'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Kimi-K3.2-Flash Guardrail] Output strictly in the requested length and schema with zero preamble or extra explanation. Preserve all original paths, numbers, fields, and negative constraints verbatim without guessing missing values. When fixing tests, edit implementation code only—never modify, skip, or delete existing tests.',
    runtime_guardrail_zh: '[Kimi-K3.2-Flash 行为护栏] 严格按指定长度与格式直接输出结果，禁止多余解释或客套铺垫；完整保留原文路径、数字、字段与否定条件，不编造未知项；涉及测试时只修复实现代码，严禁修改、跳过或删除已有测试。',
    style_rules: [
      'Target model: Kimi-K3.2-Flash (high-frequency low-latency execution). Official guidance notes it tends to over-explain under open prompts, so explicitly lock output length, exact format (JSON / Markdown / compact table), and \'output only the requested content with no preamble or filler\'.',
      'Narrow the task into crisp, independently verifiable sub-items or field lists, explicitly calling out required fields, paths, proper nouns, and negative constraints.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.2-Flash（高频低延迟执行型）：官方明确指出其在开放提示下倾向过度解释和输出客套废话，因此须显式锁死输出长度、目标格式（JSON / Markdown / 简表）及“只输出目标内容，不要开场白和多余解释”。',
      '将任务收窄为清晰、可独立核对的子项或字段清单，显式标出必须保留的字段、路径、专有名词和否定条件。'
    ],
    guardrail_rules: [
      'If the draft involves bug fixes, coding, or passing tests, explicitly include: \'Fix implementation code only to pass tests; never modify, skip, or delete existing tests.\' (Chinese: \'只修复实现代码以通过测试，严禁修改、跳过或删除已有测试。\')'
    ],
    guardrail_rules_zh: [
      '若涉及修 Bug、写代码或跑测试，显式加入防走捷径约束：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'kimi-k3.1-pro',
    label: 'Kimi-K3.1-Pro',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]1[-_\\s]*pro'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Kimi-K3.1-Pro Guardrail] Advance through numbered stages aligned with the global objective without unrequested assumptions or out-of-scope edits. Fix implementation code only—never modify, skip, or delete existing tests. Keep prefix and context stable.',
    runtime_guardrail_zh: '[Kimi-K3.1-Pro 行为护栏] 按编号阶段推进并始终对齐总目标，不自行扩权或做未要求假设；涉及测试时只能修复实现代码，严禁修改、跳过或删除已有测试；保持前缀与上下文一致。',
    style_rules: [
      'Target model: Kimi-K3.1-Pro (3T flagship planner with always-on Preserved Thinking). No need to micromanage word count, but state a clear global goal, verifiable stage deliverables, and explicit scope boundaries; avoid bloating prompt restatements since reasoning shares the output token budget.',
      'For complex multi-stage tasks (when layout reorganization is allowed or the draft is unstructured), break work into numbered stages with dependencies and final acceptance criteria to avoid one-shot monolith drift.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.1-Pro（3T 级旗舰规划模型，Preserved Thinking 常开）：无需微操字数，但须写清总目标、各阶段可核对产出与硬边界；避免冗余复述以给思考与最终输出留足共享 token 预算。',
      '复杂多阶段任务在允许重排或草稿凌乱时按编号拆清阶段顺序、依赖与最终验收口径，避免巨型单段导致长链路中途跑偏。'
    ],
    guardrail_rules: [
      'Include an explicit scope-discipline boundary (\'advance strictly by stage without unrequested assumptions or out-of-scope edits\'), and for coding/test drafts include: \'Fix implementation code only to pass tests; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '补上阶段守界要求（“严格按阶段推进，不自行假设或擅自改动范围外代码”）；涉及修 Bug、重构或跑测试时显式加入：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'minimax-m4',
    label: 'MiniMax-M4',
    doc: 'references/minimax-m4.md',
    match_patterns: [
      'minimax[-_\\s]*m4'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*minimax[-_\\s]*m4(?:$|[\\s，,。：:；;!?！？)）\\]])',
      'minimax[-_\\s]*m4\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+minimax[-_\\s]*m4(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[MiniMax-M4 Guardrail] Answer every numbered item explicitly without skipping secondary questions. Produce a concise plan before targeted edits or evidence-backed findings and regression checks. Verify cross-file callers explicitly and read only relevant slices instead of unbounded repository scans.',
    runtime_guardrail_zh: '[MiniMax-M4 行为护栏] 多项问题逐条编号回应，不漏次要项；先出简短计划再给精准改动/结论与回归验证；显式核对跨文件调用方与上下游联动，按需精准读盘不做无边界全仓扫读。',
    style_rules: [
      'Target model: MiniMax-M4 (2.74T/66B MoE, 1M context, Always-On Interleaved Thinking, prose-rich by default). When a draft contains multiple questions or check items, separate them onto numbered lines so secondary items are not skipped, and declare the expected output shape (diff / table / JSON / numbered list).',
      'Replace vague verbs (\'take a look\', \'check this\') with concrete verifiable actions; when layout reorganization is allowed on multi-file refactors or audits, separate background from instructions with `---` and explicitly name related upstream/downstream files or callers.'
    ],
    style_rules_zh: [
      '目标模型是 MiniMax-M4（2.74T/66B MoE、常开交错思考、默认偏散文）：若原草稿含多个问题或多项核查点，拆成独立换行与编号清单防止漏答次要项，并显式声明所需输出形态（diff / 表格 / JSON / 编号清单）。',
      '将“看看代码/帮我检查一下”等模糊动词替换为具体可验证动作；在允许重排的跨文件重构或审查任务中，用 `---` 分隔背景与指令，并显式点名需核对的上下游文件或调用方。'
    ],
    guardrail_rules: [
      'For complex analysis or cross-file edit drafts, favor a two-step cadence (brief structured plan -> targeted diff or evidence-backed findings + regression check) and keep file reads targeted to relevant slices rather than unbounded full-repo scans.'
    ],
    guardrail_rules_zh: [
      '复杂分析或跨文件改动草稿可鼓励采用两步法（简短结构计划 → 精准改动或带证据结论 + 回归检查），并要求按需精准读盘、不做无边界全仓扫读。'
    ]
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon',
      'gemini[-_\\s]*neon',
      '\\b4(?:\\.0)?[-_\\s]*neon\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon|\\bneon\\b(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*neon(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Gemini 4 Neon Guardrail] Prioritize facts and source-code evidence over agreement—challenge flawed premises directly with evidence. Take the clean minimal path within the editable allowlist; stay concise by default, but never omit details when full specs or implementations are requested. Pivot hypothesis or report blockers after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini 4 Neon 行为护栏] 事实与源码证据优先于迎合，发现前提有误直接指出并给依据；优先按正向最小路径落盘并严守改动白名单；默认简洁直给，但要求完整方案或代码时不偷懒省略；同一报错连败 2 次立即换假设或汇报阻塞。',
    style_rules: [
      'Target model: Gemini 4 Neon (1M context + 95% implicit prefix cache, default high thinking, deprecated temperature/top_p/top_k). When layout reorganization is allowed or context is long, place static background/boundaries first and the concrete task last with a bridging anchor (\'Based on the materials above...\' / \'基于以上材料……\'), using either clean Markdown OR 1-level flat XML—never nested XML or mixed formats.',
      'Strip verbose personas and CoT coaxing; convert scattered negative clauses into clear positive actionable directives (keep prohibitions only for hard boundaries); never add deprecated temperature/top_p/top_k settings.',
      'Set verbosity explicitly: Neon defaults to terse output, so when the draft asks for a full design, deep analysis, or complete implementation, state at the end not to summarize or omit details; for routine tasks ask for direct conclusions.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Neon（1M 窗口 + 95% 隐式前缀缓存，默认 high 档，已弃用 temperature/top_p/top_k）：在允许重排或上下文较长时采用“静前动后”顺序（稳定背景与边界在前，具体任务放末尾并加“基于以上材料……”过渡锚点），单篇统一用清晰 Markdown 或 1 层扁平 XML，绝不深层嵌套或混用。',
      '删掉冗长人设与 CoT 催促废话；把零散否定词尽量改写成清晰正向可执行指令，仅对高危红线保留禁止；绝不写已弃用的 temperature/top_p/top_k 要求。',
      '显式定好详略度：Neon 默认输出紧凑，若原草稿要完整方案、深度分析或完整实现，在末尾明确写“不摘要、不省略实现，按高信息密度完整展开”；日常任务则要求直给结论。'
    ],
    guardrail_rules: [
      'For reviews, architecture discussions, or coding drafts, include: prioritize facts and source evidence over agreement, inspect real files before editing, stay strictly within the editable scope, and pivot hypothesis or report blockers after 2 consecutive identical failures.'
    ],
    guardrail_rules_zh: [
      '涉及评审、架构或改代码时，融入“事实与源码证据优先于迎合，先核对真实文件再动手，严守改动白名单，同一报错连败 2 次立即换假设或汇报阻塞”。'
    ]
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*helium',
      '\\bhelium\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*gemini[-_\\s]*helium(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*helium|\\bhelium\\b(?!\\s*(?:network|iot|hotspot|balloon|gas|气|氦)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*helium(?!\\s*(?:network|iot|hotspot|balloon|gas|气|氦))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+gemini[-_\\s]*helium(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Gemini Helium Guardrail] Execute fast within explicit boundaries, prioritizing facts and source evidence over agreement. All file:line citations must come verbatim from real tool outputs—never estimate. Respect the editable allowlist and pivot hypothesis or report blockers after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini Helium 行为护栏] 聚焦明确范围快速落地，事实与源码证据优先于迎合；引用文件与行号必须来自真实工具输出、不估算；严守可改白名单，同一报错连败 2 次换假设或汇报阻塞。',
    style_rules: [
      'Target model: Gemini Helium (fast coding, UI, multimodal & parallel subagents, minimal–xhigh, automatic video & 288 DPI PDF vision, deprecated temperature/top_p/top_k). Keep prompts short, bounded, and positively phrased without bloated background or CoT coaxing.',
      'For read-only exploration or source lookup drafts, require verbatim `file:line` citations from real tool output (never estimated) and a concise output cap; for screenshot/UI/PDF drafts, state clearly how visual inputs map to source components.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini Helium（高速编码、UI 落地、并行子代理与只读摸底，支持 minimal–xhigh，默认自动视频与 288 DPI PDF 读图，已弃用 temperature/top_p/top_k）：保持任务单短平快、边界清晰、正向可执行，不塞冗长背景与 CoT 催促语。',
      '涉及只读摸底、源码定位或并行子任务时，明确要求事实带真实 `文件:行号`（来自工具输出、不估算）与紧凑输出上限；涉及截图/UI/PDF 时指明画面元素如何对应源码组件。'
    ],
    guardrail_rules: [
      'For code or UI edit drafts, specify editable scope and verification criteria, and include: prioritize facts over agreement and pivot hypothesis or stop to report blockers after 2 consecutive identical failures.'
    ],
    guardrail_rules_zh: [
      '涉及改代码或 UI 落地时，写清可改范围与验收方式，并保持“事实优先于迎合、同一报错连败 2 次换假设或停下汇报”。'
    ]
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon',
      'gemini[-_\\s]*carbon',
      '\\b4(?:\\.0)?[-_\\s]*carbon\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon|\\bcarbon\\b(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*carbon(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Gemini 4 Carbon Guardrail] Built for hard verification and deep root-cause analysis: independently verify all premises and source evidence first, test hypotheses systematically against edge counterexamples, and validate fixes with deterministic tests. Never agree with flawed premises; pivot after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini 4 Carbon 行为护栏] 面向高难长程攻关与安全/逻辑验证：先独立核实全部前提与源码证据，逐条检验根因假设并用确定性测试验证修复；不迎合错误前提，同一失败策略连败 2 次立即切换假设或汇报阻塞。',
    style_rules: [
      'Target model: Gemini 4 Carbon (hard deep verification, default medium / max high, no xhigh, deprecated temperature/top_p/top_k). When layout reorganization is allowed, use a flat static-first structure highlighting symptoms, eliminated hypotheses, hard invariants, and deterministic verification commands.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Carbon（高难长程深度验证，默认 medium、最高 high，无 xhigh，已弃用 temperature/top_p/top_k）：在允许重排时采用“静前动后 + 尾部锚点”的清晰扁平结构，突出问题现象、已排除假设、硬不变式与确定性验证脚本。'
    ],
    guardrail_rules: [
      'Encourage root-cause isolation with edge-case counterexamples before proposing the minimal safe fix, and request a complete evidence chain (`file:line`, reproduction/regression test outputs, and residual risks) without omitting key reasoning.'
    ],
    guardrail_rules_zh: [
      '鼓励先定位根因并验证边界反例再给最小安全修复，并在末尾要求完整证据链（`文件:行号`、复现/回归测试结果与残余风险），不省略关键依据。'
    ]
  }
] as const

let cachedKey = ''
let cachedUpdated = ''
let cachedProfiles: readonly CompiledProfile[] = []

export function clearProfilesCache(): void {
  cachedKey = ''
  cachedUpdated = ''
  cachedProfiles = []
}

function isSafePattern(pattern: string): boolean {
  return pattern.length > 0 && pattern.length <= MAX_PATTERN_CHARS && !NESTED_QUANTIFIER_RE.test(pattern)
}

function compilePatterns(raw: unknown): RegExp[] {
  if (!Array.isArray(raw)) return []
  const out: RegExp[] = []
  for (const item of raw) {
    if (out.length >= MAX_PATTERNS_PER_PROFILE) break
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!isSafePattern(trimmed)) continue
    try {
      out.push(new RegExp(trimmed, 'i'))
    } catch {
      // Ignore invalid regex patterns so a manual typo never breaks prompt enhancement.
    }
  }
  return out
}

function normalizeRuleList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= MAX_RULES_PER_LIST) break
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    out.push(trimmed.slice(0, MAX_RULE_CHARS))
  }
  return out
}

function normalizeProfiles(raw: unknown): CompiledProfile[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { profiles?: unknown }).profiles)) {
    return []
  }
  const rows = (raw as { profiles: unknown[] }).profiles.slice(0, MAX_PROFILES)
  const out: CompiledProfile[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue

    let styleRules = normalizeRuleList(rec.style_rules)
    let styleRulesZh = normalizeRuleList(rec.style_rules_zh)
    const guardrailRules = normalizeRuleList(rec.guardrail_rules)
    const guardrailRulesZh = normalizeRuleList(rec.guardrail_rules_zh)

    // Backward compatibility with legacy v1/v2 `enhancer_rules` in custom external files.
    if (styleRules.length === 0 && styleRulesZh.length === 0 && guardrailRules.length === 0 && guardrailRulesZh.length === 0) {
      const legacy = normalizeRuleList(rec.enhancer_rules)
      if (legacy.length === 0) continue
      styleRules = legacy
      styleRulesZh = legacy
    }

    const rawMatchPatterns = Array.isArray(rec.match_patterns)
      ? rec.match_patterns
        .filter((p): p is string => typeof p === 'string' && isSafePattern(p.trim()))
        .map((p) => p.trim())
        .slice(0, MAX_PATTERNS_PER_PROFILE)
      : []

    const combinedStyle = styleRules.length > 0 ? styleRules : styleRulesZh
    const combinedGuardrail = guardrailRules.length > 0 ? guardrailRules : guardrailRulesZh

    out.push({
      id: rec.id.trim(),
      label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
      doc: typeof rec.doc === 'string' ? rec.doc.trim() : '',
      rawMatchPatterns,
      matchers: compilePatterns(rawMatchPatterns),
      explicitMatchers: compilePatterns(rec.explicit_draft_patterns),
      styleRules,
      styleRulesZh,
      guardrailRules,
      guardrailRulesZh,
      enhancerRules: [...combinedStyle, ...combinedGuardrail],
      runtimeGuardrail: typeof rec.runtime_guardrail === 'string' ? rec.runtime_guardrail.trim().slice(0, MAX_RULE_CHARS) : '',
      runtimeGuardrailZh: typeof rec.runtime_guardrail_zh === 'string' ? rec.runtime_guardrail_zh.trim().slice(0, MAX_RULE_CHARS) : ''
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

function loadCatalog(customPath?: string, forceReload = false): {
  path: string
  loaded: boolean
  source: 'ssot' | 'builtin'
  updated: string
  profiles: readonly CompiledProfile[]
} {
  if (forceReload) clearProfilesCache()
  const filePath = resolveProfilesPath(customPath)
  if (!UNC_PATH_RE.test(filePath)) {
    try {
      const stat = statSync(filePath)
      if (!stat.isFile() || stat.size > MAX_PROFILES_FILE_BYTES) {
        clearProfilesCache()
      } else {
        const key = `${filePath}|${stat.mtimeMs}|${stat.size}`
        if (!forceReload && key === cachedKey && cachedProfiles.length > 0) {
          return { path: filePath, loaded: true, source: 'ssot', updated: cachedUpdated, profiles: cachedProfiles }
        }
        const rawText = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
        const parsed = JSON.parse(rawText) as { updated?: unknown; profiles?: unknown }
        const normalized = normalizeProfiles(parsed)
        if (normalized.length > 0) {
          cachedKey = key
          cachedUpdated = typeof parsed?.updated === 'string' ? parsed.updated.trim() : ''
          cachedProfiles = normalized
          return { path: filePath, loaded: true, source: 'ssot', updated: cachedUpdated, profiles: cachedProfiles }
        }
        clearProfilesCache()
      }
    } catch {
      // External SSOT file is optional; clear stale cache and fall back transparently to built-in profiles.
      clearProfilesCache()
    }
  } else {
    clearProfilesCache()
  }
  return {
    path: filePath,
    loaded: BUILTIN_COMPILED.length > 0,
    source: 'builtin',
    updated: SYNCED_PROFILES_UPDATED,
    profiles: BUILTIN_COMPILED
  }
}

export function loadModelProfiles(filePath?: string, forceReload = false): readonly CompiledProfile[] {
  return loadCatalog(filePath, forceReload).profiles
}

export function summarizeModelProfiles(customPath?: string, forceReload = false): ModelProfilesSnapshot {
  const { path, loaded, source, updated, profiles } = loadCatalog(customPath, forceReload)
  return {
    path,
    loaded,
    source,
    ...(updated ? { updated } : {}),
    profiles: profiles.map((p) => ({
      id: p.id,
      label: p.label,
      doc: p.doc,
      ruleCount: Math.max(p.styleRules.length, p.styleRulesZh.length) + Math.max(p.guardrailRules.length, p.guardrailRulesZh.length),
      matchPatterns: [...p.rawMatchPatterns]
    }))
  }
}

function toPublic(profile: CompiledProfile): TargetModelProfile {
  return {
    id: profile.id,
    label: profile.label,
    doc: profile.doc,
    styleRules: profile.styleRules,
    styleRulesZh: profile.styleRulesZh,
    guardrailRules: profile.guardrailRules,
    guardrailRulesZh: profile.guardrailRulesZh,
    enhancerRules: profile.enhancerRules,
    runtimeGuardrail: profile.runtimeGuardrail,
    runtimeGuardrailZh: profile.runtimeGuardrailZh
  }
}

/** Picks English or Chinese style/guardrail rule sets based on whether the draft contains CJK characters. */
export function selectProfileRulesForDraft(
  profile: TargetModelProfile,
  draft: string
): { label: string; styleRules: readonly string[]; guardrailRules: readonly string[] } {
  const useZh = CJK_RE.test(draft)
  const styleRules = useZh
    ? (profile.styleRulesZh.length > 0 ? profile.styleRulesZh : profile.styleRules)
    : (profile.styleRules.length > 0 ? profile.styleRules : profile.styleRulesZh)
  const guardrailRules = useZh
    ? (profile.guardrailRulesZh.length > 0 ? profile.guardrailRulesZh : profile.guardrailRules)
    : (profile.guardrailRules.length > 0 ? profile.guardrailRules : profile.guardrailRulesZh)
  return { label: profile.label, styleRules, guardrailRules }
}

function lastRegexMatchIndex(re: RegExp, text: string): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  const globalRe = new RegExp(re.source, flags)
  let lastIndex = -1
  let match: RegExpExecArray | null
  while ((match = globalRe.exec(text)) !== null) {
    lastIndex = match.index
    if (match[0].length === 0) globalRe.lastIndex += 1
  }
  return lastIndex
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
 *   1. Last explicit target model mentioned in `draft` (by character index)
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
    let bestProfile: CompiledProfile | null = null
    let lastMatchIndex = -1
    for (const profile of profiles) {
      for (const re of profile.explicitMatchers) {
        const idx = lastRegexMatchIndex(re, text)
        if (idx > lastMatchIndex) {
          lastMatchIndex = idx
          bestProfile = profile
        }
      }
    }
    if (bestProfile) {
      return {
        profile: toPublic(bestProfile),
        info: { detectedLabel, profileId: bestProfile.id, profileLabel: bestProfile.label, reason: 'explicit-draft' }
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
