# Changelog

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
