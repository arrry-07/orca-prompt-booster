// Loads target-model prompt adaptation profiles from the shared Magpie SSOT file or built-in defaults.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelMatchInfo, ModelProfilesSnapshot } from './protocol.ts'

export const SYNCED_PROFILES_UPDATED = '2026-12-28'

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
 * Built-in baseline profiles synced verbatim with `model-prompt-profiles` (v3 · 9 concrete models, 2026-12-28).
 * Used automatically when no external `profiles.json` SSOT file is present on disk.
 */
export const BUILTIN_MODEL_PROFILES_DATA = [
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek-V4.1-Flash (1214)',
    doc: 'references/deepseek.md',
    match_patterns: [
      'deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?',
      'deepseek[-_\\s]*flash',
      'cc-deepseek',
      'deepseek\\s*\\+\\s*kimi'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[DeepSeek-V4.1-Flash Guardrail] Execute clear goals or small edits directly without mentally simulating the whole project. On multi-step work, plan only the current step, write and test one module at a time, and let real feedback replace speculation. Stop deliberating and switch to minimal probing or implementation once repeating options, guessing unstated specs, or going 2 rounds without new evidence. Batch read-only lookups, make targeted local edits, and change hypothesis/path on tool failure (pivot or report blockers after 2 same-class failures).',
    runtime_guardrail_zh: '[DeepSeek-V4.1-Flash 行为护栏] 目标明确或小改直接执行，不在脑内预演全项目；多步任务只规划当前一步，写完单模块即落盘测验，用真实反馈代替推演；出现反复权衡、猜测未写规格或连续2轮无新证据时，立刻停想转最小取证或落地；批量只读、精准局部改，工具/测试失败须先改假设或路径再试，不原样重试，同类2败即换策或报阻塞。',
    style_rules: [
      'Target model: DeepSeek-V4.1-Flash (552B MoE CED, 1M prefix cache, Thinking in Tool-Use + parallel tool calls). When restructuring is allowed, use a crisp Zero-Shot 3-part skeleton: \'Goal (1 sentence) / Scope & Entry / Step-by-Step Edit & Verification\' (static background first for cache hits); strip personas and CoT coaxing (\'think deeply step by step\').',
      'Replace vague \'think less\' slogans with concrete execution granularity: exact file scope, single-step module/test milestones, and explicit stop/verification commands; avoid few-shot clutter.',
      'If the draft requests JSON output, keep the literal word \'json\' and an explicit field schema in the rewritten prompt.',
      'Specify targeted local edits over full-file rewrites and narrow open-ended \'check/optimize everything\' into bounded verifiable checks.'
    ],
    style_rules_zh: [
      '目标模型是 DeepSeek-V4.1-Flash（552B MoE CED、1M 前缀缓存、Thinking in Tool-Use + 并行工具调用）：允许重排时采用极简零样本三段骨架「目标（一句话） / 范围与入口 / 单步落盘与验收」，静态背景前置吃缓存，删除人设与 CoT 催促语（“一步步深度思考/仔细权衡”）。',
      '用可执行粒度替代笼统的“少思考”口号：写清精确文件范围、单步模块落盘与验收命令、明确止损口径；不堆砌多余 few-shot 示例或冲突格式框。',
      '若原草稿要求 JSON 输出，确保改写稿中显式包含 `json` 字样与明确字段模板。',
      '代码修改要求精准局部替换（避免整文件重写），把开放式“全面检查/优化”收敛为有界可验证检查项。'
    ],
    guardrail_rules: [
      'For coding, debugging, refactoring, or multi-step tool tasks (not one-line factual Q&A), include concrete state-transition stop rules instead of emotional slogans: plan only the current step\'s interface and test, write and verify module-by-module rather than mentally simulating the whole project, stop deliberating and act/probe once repeating options or lacking new evidence for 2 turns, and change hypothesis/path on tool failure without repeating identical failing commands (pivot or report blocker after 2 same-class failures).'
    ],
    guardrail_rules_zh: [
      '面向开发、排障、重构或多步工具任务（非一句话问答），并入可执行的思考与工具边界（不用情绪化口号）：只规划当前一步的接口与验证并逐模块落盘测试、不在脑内预演全项目；出现反复权衡、猜测未写规格或连续2轮无新证据即停想转入取证或落地；工具/测试失败须先改假设或路径再试，不原样重试，同类连败2次换策或报阻塞。'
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
    runtime_guardrail: '[GPT-6.3 Astra Guardrail] Outcome-first autonomous closure: read relevant source and nearby tests, complete minimal edits, verify checks and final diff. Errors must fail loudly with context—no speculative try/catch, silent fallbacks, or dead compatibility shims. Pause only for externally visible contract or irreversible ambiguities.',
    runtime_guardrail_zh: '[GPT-6.3 Astra 行为护栏] 结果导向自主闭环：读相关源码与近邻测试后一次完成最小实现、验证与 diff 核对；错误带上下文显式失败，禁猜测性 try/catch、静默兜底与死兼容层；仅影响外部契约或不可逆变更时先确认。',
    style_rules: [
      'Target model: GPT-6.3 Astra (complex engineering & persistent execution). When restructuring is allowed, explicitly organize into OpenAI\'s Outcome-First 4-part Codex skeleton in the draft\'s own language (\'Goal / Context / Constraints / Done When\' or \'目标 / 入口与上下文 / 约束 / 完成标准\')—never micromanage intermediate steps or use legacy GPT-5 scaffolding.',
      'Streamline negative constraints: strip repetitive style lectures and conflicting MUST/NEVER rules that trigger approval-pause loops; explicitly grant autonomy for routine reversible decisions.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.3 Astra（复杂工程与持久化执行）：允许重排时显式按 OpenAI Codex 四段骨架组织——「目标 / 入口与上下文 / 约束 / 完成标准」（英文用 Goal / Context / Constraints / Done When），绝不微操中间步骤或套用旧版 GPT-5 脚手架。',
      '精简否定说教：删除重复风格说教与互相冲突的“必须/禁止”条款以防触发反问停顿（approval pause），明确授权常规可逆实现自主推进到验收。'
    ],
    guardrail_rules: [
      'For code implementation, refactoring, or debugging drafts, include outcome-first autonomous closure (read source & nearby tests -> minimal complete edit -> run verification & check diff), fail-loud error handling (no speculative try/catch, silent fallbacks, or dead shims), and pause only on externally visible contract or irreversible ambiguities.'
    ],
    guardrail_rules_zh: [
      '涉及代码实现、重构或排障时，融入结果导向自主闭环（读源码与近邻测试 → 最小完整改动 → 跑校验核 diff）、显式失败约束（禁猜测性 try/catch、静默兜底与死兼容层），仅在影响外部可见契约或不可逆变更时停下确认。'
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
    runtime_guardrail: '[GPT-6.2 Sol Guardrail] Make the minimal complete edit for the single stated target. Errors must fail loudly with context—no speculative try/catch or silent fallback. Execute and verify routine details directly without approval pauses.',
    runtime_guardrail_zh: '[GPT-6.2 Sol 行为护栏] 单一目标做最小改动；错误带上下文显式失败，禁猜测性 try/catch 或静默兜底；常规细节直行验证，不无故追问。',
    style_rules: [
      'Target model: GPT-6.2 Sol (low-latency lightweight edits & fast tasks). Keep output ultra-compact as a tight 4-line outcome card (\'Goal / Entry / Hard Constraint / Minimal Check\')—avoid heavy section prose or multi-step workflow boilerplate that inflates latency.',
      'Strip step-by-step procedural lectures and broad repo background; keep scope to a single focused target rather than cross-service refactors.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.2 Sol（低延迟轻量改动与快处理）：采用极简 4 行紧凑清单骨架「目标 / 精确入口 / 硬约束 / 最小验收」，严格控短篇幅，去掉会显著拖慢推理的长段背景与流程说教。',
      '聚焦单一目标与精确入口，不塞入跨模块探索背景或重型工程脚手架，避免把多服务重构混入单条指令。'
    ],
    guardrail_rules: [
      'Keep Sol\'s guardrail short to avoid latency inflation: minimal complete edit for the stated target, fail loudly with context (no speculative try/catch or silent fallback), and execute routine details directly without approval-pause loops.'
    ],
    guardrail_rules_zh: [
      '保持 Sol 护栏极简防耗时膨胀：只做单一目标最小改动、错误带上下文显式失败（禁猜测性 try/catch 与静默兜底）、常规细节直接落地验证不无故反问。'
    ]
  },
  {
    id: 'kimi-k3.2-flash',
    label: 'Kimi-K3.2-Flash',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]2[-_\\s]*flash',
      'flash-text',
      'flash\\s*文本快处理'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Kimi-K3.2-Flash Guardrail] Preserve all original paths, numbers, proper nouns, and negative/exclusion clauses verbatim; mark missing fields as unknown. Output the requested schema directly without preamble while never dropping source constraints. Fix implementation code only—never modify, skip, or delete existing tests.',
    runtime_guardrail_zh: '[Kimi-K3.2-Flash 行为护栏] 完整保留原文路径、数字、专有名词及“不含/除外/不得”等否定条件，缺项标未知；直出指定格式去客套但不删约束；测试只修实现，严禁修改、跳过或删除已有测试。',
    style_rules: [
      'Target model: Kimi-K3.2-Flash (high-volume low-latency executor). When restructuring is allowed, use a strict schema-first 3-block layout: \'Output Format (no preamble) / Preserved Constraints (paths, numbers, exclusions) / Narrow Task Items\', prioritizing verbatim fidelity over brevity so negative/exclusion clauses (\'excludes\', \'not allowed\', \'except\') are never dropped.',
      'Keep tasks narrow, modular, and independently verifiable with explicit field lists or target file scope; include a concrete field schema when JSON or structured output is requested.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.2-Flash（高频低延迟执行器）：允许重排时采用 Schema 优先三段骨架「输出格式（直出无客套） / 原文必保约束（路径、数字与不含/除外/不得等否定项置顶） / 窄边界执行清单」，保真优先于压字数，绝不删原否定与排除条款。',
      '将任务收敛为窄边界、可独立核对的子项或字段清单；要求结构化/JSON 输出时显式写出字段模板并写明“只输出指定内容，不加开场白与解释”。'
    ],
    guardrail_rules: [
      'Prioritize fidelity to original paths, numbers, proper nouns, and all negative/exclusion clauses (mark missing info as unknown rather than guessing); omit preamble without dropping source constraints; for coding/test tasks include: \'Fix implementation code only; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '优先要求完整保留原文路径、数字、专有名词及全部否定/排除条款（缺项标未知不编造），仅删废话不删业务约束；涉及编码或测试时明确“只修复实现代码，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'kimi-k3.1-pro',
    label: 'Kimi-K3.1-Pro',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]1[-_\\s]*pro',
      'kmodel_latest'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Kimi-K3.1-Pro Guardrail] Lock onto the global goal, hard constraints, and key unknowns first; deliver dependency-ordered stages while budgeting reasoning so final output is never truncated. List unstated facts as unknowns without expanding scope. Fix implementation code only—never modify, skip, or delete existing tests.',
    runtime_guardrail_zh: '[Kimi-K3.1-Pro 行为护栏] 先锁总目标、硬约束与未知项，按依赖分阶段产出并控思考篇幅保输出不截断；未给信息单列未知不扩权；测试只修实现，严禁修改、跳过或删除已有测试。',
    style_rules: [
      'Target model: Kimi-K3.1-Pro (3T flagship orchestrator with always-on Preserved Thinking sharing output token budget). When restructuring is allowed, use a staged orchestration layout: \'Static Context / Global Goal & Hard Boundaries / Numbered Dependency Stages (1..N) / Unknowns & Stop Conditions / End-of-Prompt Red-Line Recap\'.',
      'Keep each stage\'s deliverable crisp and avoid redundant restatements so shared reasoning+output budget is never exhausted before the final answer.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.1-Pro（3T 级旗舰编排与深度规划模型，Preserved Thinking 与最终输出共享 token 预算）：允许重排时采用分阶段编排骨架「稳定背景（前置） / 总目标与硬边界 / 按依赖编号的阶段（阶段 1…N） / 未知项与停止条件 / 末尾关键红线重申」。',
      '每个阶段只写清依赖关系与可核对产出，删掉冗余复述给共享的思考+输出预算留足空间，防超长文注意力漂移或截断。'
    ],
    guardrail_rules: [
      'Anchor on global goal, hard constraints, and explicit unknowns before detailing stages, budget reasoning so final output is never truncated, never silently assume unstated production facts or expand scope, and for coding/test tasks include: \'Fix implementation code only; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '要求先锁定总目标、硬约束与关键未知项并控制思考篇幅防输出截断，未给细节显式列为未知/假设而不自行拍板扩权；涉及编码/测试必加“只修复实现代码，严禁修改、跳过或删除已有测试”。'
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
    runtime_guardrail: '[MiniMax-M4 Guardrail] Keep planning inside internal interleaved thinking—do not open visible output with a long plan; answer every numbered item directly without skipping secondary points. Verify direct upstream/downstream callers and state consistency first. Refine hypotheses from tool outputs and read targeted slices only.',
    runtime_guardrail_zh: '[MiniMax-M4 行为护栏] 规划留内部交错思考，正文不先写长计划，直接编号逐条给结论/改动防漏项；先核上下游调用方与状态一致；按工具反馈修正，仅精准读切片防扫仓。',
    style_rules: [
      'Target model: MiniMax-M4 (2.74T/66B MoE, Always-On Interleaved Thinking, prose-rich by default). When restructuring is allowed, place static context above a `---` divider and place explicit numbered items (`1. 2. 3.`) below it so secondary questions are never skipped; keep planning inside internal thinking instead of forcing a long visible plan preamble.',
      'Explicitly declare the exact output shape (numbered findings / diff / table / JSON) and name upstream/downstream callers to check so cross-file ripples are not missed.'
    ],
    style_rules_zh: [
      '目标模型是 MiniMax-M4（2.74T/66B MoE、常开交错思考、默认偏散文）：允许重排时显式用 `---` 分隔上半部分「背景与范围」和下半部分「独立换行编号清单（1. 2. 3.）」，把每个问题/核查点拆成单独编号行防漏答，且不强迫正文先吐长篇计划（规划留在内部交错思考）。',
      '在指令末尾显式声明输出形态（编号结论 / diff / 表格 / JSON），并点名需要联动核对的上下游调用方，防跨文件盲区。'
    ],
    guardrail_rules: [
      'Direct MiniMax-M4 to keep planning inside interleaved thinking and output numbered, evidence-backed findings/edits directly without prose padding, check direct upstream/downstream callers and state consistency, iterate hypotheses from real tool outputs, and read only targeted slices to avoid quota burn.'
    ],
    guardrail_rules_zh: [
      '引导 MiniMax-M4 将规划留在内部交错思考、正文直出编号结论/改动与验证点（不铺散文、不漏次要项），改动或审查前核对上下游调用方与状态一致性，按工具输出迭代修正并仅精准读切片防额度耗尽。'
    ]
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon',
      'gemini[-_\\s]*neon',
      '\\b4(?:\\.0)?[-_\\s]*neon\\b',
      'orchestrator[-_\\s]*\\(?neon\\)?'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon|\\bneon\\b(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*neon(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Gemini 4 Neon Guardrail] Prioritize facts and source-code evidence over agreement—challenge flawed premises with evidence before proposing edits. Take the clean minimal positive path within the editable allowlist; stay concise by default, yet expand fully without omitting details when full specs or code are requested. Pivot or report blockers after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini 4 Neon 行为护栏] 事实与源码证据优先于迎合，前提有误先举证纠正再给方案；在改动白名单内按正向最小路径落盘；默认直给结论，要求完整方案或代码时完整展开不省略；同报错连败2次换假设或报阻塞。',
    style_rules: [
      'Target model: Gemini 4 Neon (1M context + 95% implicit prefix cache, default high thinking, deprecated temperature/top_p/top_k). When restructuring is allowed, enforce a static-first + tail-anchor skeleton: place static background, rules, and editable allowlist first (clean Markdown headings OR 1-level flat XML, never nested/mixed), then open the final task block with an explicit bridging anchor (\'Based on the context above...\') and close with explicit verbosity control.',
      'Convert scattered negative prohibitions into crisp positive actionable directives (keep prohibitions only for hard red lines), strip personas/CoT coaxing, and never mention deprecated temperature/top_p/top_k.',
      'Control verbosity explicitly at the end: Neon defaults to terse output, so state either \'give conclusions directly\' (routine) or \'expand completely without summarizing or omitting details\' (full design/review/implementation).'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Neon（1M 窗口 + 95% 隐式前缀缓存、默认 high 档、已弃用 temperature/top_p/top_k）：允许重排时强制采用「静前动后 + 尾部过渡锚点」骨架——前半段放稳定背景、规则与可改白名单（统一清晰 Markdown 或 1 层扁平 XML，绝不嵌套或混用），后半段以“基于以上背景，请完成以下任务：”过渡锚点引出具体目标，并在文末显式写明详略度要求。',
      '将零散否定句改写成清晰正向可执行指令（仅高危红线保留禁止），删掉冗长人设与 CoT 催促语，绝不写已弃用的 temperature/top_p/top_k。',
      '文末显式锁定详略度：Neon 默认输出紧凑，要完整方案、深度评审或完整实现时明确写“不摘要、不省略细节，按高信息密度完整展开”；日常排查则写“直给结论与依据”。'
    ],
    guardrail_rules: [
      'For reviews, architecture design, or coding drafts, include anti-glazing evidence priority (challenge flawed premises with source facts before proposing edits), strict editable allowlist, explicit verbosity control, and a 2-strike pivot/blocker rule.'
    ],
    guardrail_rules_zh: [
      '涉及评审、架构或改代码时，融入反迎合证据优先（前提有误先举证纠正再给方案）、严守可改白名单、显式详略控制，以及同一报错连败 2 次立即换假设或汇报阻塞。'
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
    runtime_guardrail: '[Gemini Helium Guardrail] Execute fast within explicit boundaries; every file:line citation and fact must come verbatim from real tool outputs—never estimate. Map UI/screenshot/PDF elements accurately to source components. Keep reports compact and pivot or report blockers after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini Helium 行为护栏] 聚焦明确范围快速落地，所有文件:行号与事实必须直出真实工具输出、绝不估算；处理截图/UI/PDF 时将画面元素精确对应源码组件；汇报保持紧凑，同报错连败2次换假设或报阻塞。',
    style_rules: [
      'Target model: Gemini Helium (low-latency coding, UI implementation, multimodal 288 DPI PDF/video & parallel read-only subagents, deprecated temperature/top_p/top_k). When restructuring is allowed, use a compact positive 3-field task card: \'Task / Read-Write Allowlist / Verbatim Evidence & Length Cap\', with zero bloated background or CoT coaxing.',
      'For exploration or subagent tasks, require verbatim `file:line` citations from real tool output (never estimated) and a compact output cap; for screenshot/UI/PDF tasks, map visual regions directly to source components.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini Helium（高速编码、UI 落地、多模态 288 DPI PDF/视频与并行只读子代理，已弃用 temperature/top_p/top_k）：允许重排时采用短平快正向三栏任务卡「执行目标 / 读写白名单 / 实测证据与紧凑回报上限」，全篇正向直给、零背景铺垫与 CoT 催促语。',
      '涉及只读摸底或源码定位时，强制要求所有 `文件:行号` 直出真实工具输出（绝不估算）并设紧凑回报上限；涉及截图/UI/PDF 时明确要求将画面元素对应到源码组件。'
    ],
    guardrail_rules: [
      'For fast execution, UI, or exploration drafts, enforce exact editable/read scope, verbatim tool-backed `file:line` citations with zero estimation, visual-to-source alignment when handling screenshots/PDFs, compact reporting, and a 2-strike pivot/blocker stop.'
    ],
    guardrail_rules_zh: [
      '面向快执行、UI 落地或摸底任务，强调范围清晰、所有 `文件:行号` 必须来自真实工具输出且不估算、视觉输入对应源码组件、回报紧凑，以及同类报错连败 2 次换策或报阻塞。'
    ]
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon',
      'gemini[-_\\s]*carbon',
      '\\b4(?:\\.0)?[-_\\s]*carbon\\b',
      'orchestrator[-_\\s]*\\(?carbon\\)?'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon|\\bcarbon\\b(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*carbon(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    runtime_guardrail: '[Gemini 4 Carbon Guardrail] Independently verify all premises and invariants first, falsify candidate root causes with edge counterexamples or minimal repros, then apply the minimal safe fix. Close with deterministic test outputs and complete file:line evidence without agreeing with flawed premises; pivot after 2 consecutive identical failures.',
    runtime_guardrail_zh: '[Gemini 4 Carbon 行为护栏] 先独立核实全部前提与不变式，对候选根因构造边界反例或最小复现，再落最小安全修复；用确定性测试输出与完整文件:行号证据链收口，不迎合错误前提，同策略连败2次切换假设或报阻塞。',
    style_rules: [
      'Target model: Gemini 4 Carbon (hard deep verification, security & concurrency root-cause debugging; default medium / max high, no xhigh, deprecated temperature/top_p/top_k). When restructuring is allowed, use a flat static-first + tail-anchor verification sheet: \'Symptoms & Eliminated Hypotheses / Hard Invariants / Root-Cause Falsification & Minimal Safe Fix / Deterministic Verification & Full Evidence Chain\'.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Carbon（高难长程深度验证、安全与并发根因攻关，默认 medium、最高 high、无 xhigh，已弃用 temperature/top_p/top_k）：允许重排时采用「静前动后 + 尾部锚点」四段攻关单骨架「问题现象与已排除假设 / 硬不变式与前提核查 / 根因反例证伪与最小安全修复 / 确定性验证脚本与完整证据链」。'
    ],
    guardrail_rules: [
      'Require independent premise and invariant verification, falsifying root-cause hypotheses with edge-case counterexamples or minimal repros before applying the minimal safe fix, and closing with deterministic test outputs, full `file:line` evidence, and residual risks.'
    ],
    guardrail_rules_zh: [
      '要求先独立核实前提与硬不变式、为候选根因构造边界反例或最小复现再给最小安全修复，并以确定性测试输出、完整 `文件:行号` 证据链与残余风险收口，同策略连败 2 次切换假设或报阻塞。'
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

export function resolveDefaultProfilesPath(): string {
  try {
    if (statSync(DEFAULT_PROFILES_PATH).isFile()) return DEFAULT_PROFILES_PATH
  } catch {
    // Sandboxed test runners may redirect HOME; fall back to the real Windows user profile path.
  }
  const user = process.env.USERNAME || ''
  if (user && /^[A-Za-z0-9._ -]+$/.test(user)) {
    const drive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')
    const candidate = join(`${drive}\\`, 'Users', user, '.config', 'magpie', 'library', 'prompt-templates', 'model-profiles', 'profiles.json')
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Leave default fallback to caller.
    }
  }
  return DEFAULT_PROFILES_PATH
}

export function resolveProfilesPath(customPath?: string): string {
  const custom = typeof customPath === 'string' ? customPath.trim() : ''
  if (custom) return custom
  return process.env.MODEL_PROMPT_PROFILES || process.env.MAGPIE_MODEL_PROFILES || resolveDefaultProfilesPath()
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
