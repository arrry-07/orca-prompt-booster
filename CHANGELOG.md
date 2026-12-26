# Changelog

## 0.4.0 — 2026-12-26

- Aligned single-step prompt enhancement behavior with `agy-powertools` (no tier popups, proportional polish, strict preservation of paths, symbols, numbers, limits, and placeholders).
- Added concrete per-model prompt adaptation backed by 9 built-in profiles (`DeepSeek-V4.1-Flash`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `Kimi-K3.2-Flash`, `Kimi-K3.1-Pro`, `MiniMax-M4`, `Gemini 4 Neon`, `Gemini Helium`, `Gemini 4 Carbon`) synced with [model-prompt-profiles](https://github.com/arrry-07/model-prompt-profiles), with automatic composer target-model detection, strict anti-misrouting, and external `profiles.json` hot-reload.
- Added the **Profiles / 模型适配** settings tab with 7 persistent controls (target matching mode, unmatched fallback, rewrite intensity, output detail, preserve format, model guardrails toggle, custom `profiles.json` path) plus live last-match visibility.
- 对齐 `agy-powertools` 单步提示词整理模式（取消档位弹窗、按复杂度适度整理、原样保留路径/标识符/数字/限制与占位符）；新增按具体目标模型差异化改写（内置 9 套具体型号档案，防跨代串配，支持热读外部 `profiles.json`）与「模型适配」设置页签（7 项持久化参数及最近命中展示）。

## 0.3.1 — 2026-12-22

- When a local CLI such as Claude Code is missing, the message now says how to pick another model.
- The README explains why this plugin is not in Orca's community catalog.
- 本机没装对应命令行时，提示里会说明怎么换模型；README 说明了为什么不在官方社区目录里。

## 0.3.0 — 2026-12-22

- English interface. The button, popups, menu, settings panel, status bar and messages follow Orca's language: Chinese when Orca is in Chinese, English otherwise.
- Questions are asked in the language of the draft.
- 新增英文界面，跟随 Orca 的语言自动切换；提问使用草稿的语言。

## 0.2.0 — 2026-12-22

First public release.

- 三档增强力度：轻度润色、适度增强、详细扩写。每次点按钮时弹窗选择，也可以固定用一档。
- 清楚的短需求只理顺语句；前两档有字数上限，不再把一句话扩成一大段。
- 轻度润色不提问，也不读取项目信息。
- 默认模型改为本机 Claude Code 的 `haiku`，可在面板里换。

*Three rewrite levels, picked in a popup before each rewrite. Clear short drafts stay short. The light level asks nothing and reads nothing from the project.*
