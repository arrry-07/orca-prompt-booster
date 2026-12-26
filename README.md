# Prompt Booster for Orca

**English** | [简体中文](README.zh-CN.md)

A prompt enhancer built for [Orca](https://github.com/stablyai/orca), aligned with `agy-powertools`'s single-step prompt enhancement. It adds a button beside Send in the chat box: click it (or press `Alt+Shift+E`) to tidy and clarify your draft in place, and click again to undo. **It never sends anything for you.**

![Prompt Booster button beside Send in Orca's chat box](assets/cover.png)

The interface follows Orca's language: Chinese when Orca is in Chinese, English otherwise. Rewrites come back in the language of your draft. This is a community plugin, not affiliated with Stably.

## Behavior

- **No tiers, no follow-up popups.** One click rewrites the draft directly into a clearer, directly sendable prompt without adding unmentioned technical solutions, steps, or scope.
- **Proportional polish.** Clear, short drafts stay concise; complex or messy drafts get structured clarification.
- **Preserves exact details.** Identifiers, file paths, symbol names, commands, error strings, URLs, slash commands, numbers, limits, images, and file references are kept intact. If a placeholder marker is lost or duplicated, nothing is written.
- **Leaves your typing alone.** If you edit the draft meanwhile, the result waits until you take it. Switching chats never puts it in the wrong one.
- **Model-aware prompt adaptation.** Automatically detects the active concrete target model in Orca's composer (or explicit mentions inside your draft) and applies tailored rewrite rules from 9 built-in concrete profiles (`DeepSeek-V4.1-Flash`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `Kimi-K3.2-Flash`, `Kimi-K3.1-Pro`, `MiniMax-M4`, `Gemini 4 Neon`, `Gemini Helium`, `Gemini 4 Carbon`) synced with [model-prompt-profiles](https://github.com/arrry-07/model-prompt-profiles). Strict matching prevents cross-generation misrouting (e.g., `GPT-5` never falls into `GPT-6.2 Sol`), and external `profiles.json` files (via the `MODEL_PROMPT_PROFILES` environment variable or the panel's custom path) hot-reload automatically.
- **Dedicated Profiles settings tab.** Configure target-model matching (`auto` / `off` / forced profile), unmatched fallback (`generic` or concrete profile), rewrite intensity (`light` / `balanced` / `structured`), output detail (`concise` / `balanced` / `detailed`), format preservation, model guardrail toggle, and custom `profiles.json` path—plus live visibility of the last detected model match.
- **Your choice of model.** Local Claude Code, Codex or Antigravity (`agy`); the [Magpie](https://github.com/yetone/magpie) gateway; or any OpenAI-compatible, Anthropic or Gemini endpoint you add. A fallback model is optional.
- Light and dark themes, narrow windows, side-by-side chats, and a shortcut (`Alt+Shift+E` by default).

## Install

Needs Orca 1.4.318 or later. Tested on Windows 11; macOS and Linux are untested.

### 1. Add the plugin

In Orca, open **Settings → Plugins → Add plugin → From a Git URL…** and enter:

```
https://github.com/arrry-07/orca-prompt-booster
```

Or use the command line. The first run lists the access it asks for and prints the full command with `--approve`:

```sh
orca plugin install arrry-07/orca-prompt-booster
```

You won't find it in Orca's community catalog. Listed plugins may not add code to Orca's own page, and today that is the only way to put a button in the chat box.

### 2. Start Orca with a debugging port

Orca has no plugin API for the chat box yet, so this plugin adds its button through Electron's own debugging port. It changes none of Orca's files, but Orca has to be started with `--remote-debugging-port=0`.

> [!WARNING]
> While the port is open, **any program on this computer** can use it to read and control the Orca window, chats included. It listens on 127.0.0.1 only, so other machines can't reach it. Avoid it on a shared computer, and skip this plugin if that trade-off isn't acceptable to you.

If Orca opens the chat box to plugins ([stablyai/orca#44069](https://github.com/stablyai/orca/issues/44069)), this plugin will move to that and drop the flag.

- **Windows:** right-click the Orca shortcut → Properties → add a space and `--remote-debugging-port=0` to the end of Target.
- **macOS** (untested): `open -a Orca --args --remote-debugging-port=0`
- **Linux** (untested): add `--remote-debugging-port=0` to the end of the launch command.

Then quit Orca completely, tray icon included, and open it from that shortcut.

### 3. Pick a model

The default is `haiku` through your local Claude Code, which works if you are signed in. If Claude Code is not installed, switch to Codex, Antigravity (`agy`), Magpie, or any custom OpenAI-compatible/Anthropic/Gemini API source in the Prompt Booster panel (or via the small arrow beside the button).

## Troubleshooting

**No button, and the status bar says “Booster: reopen Orca”.** Orca was started without the flag. A restart after an automatic update often drops it. Quit completely and use the shortcut again.

**Where it doesn't work.** Terminal inputs and the mobile app. Commands that start with `/` are never rewritten.

**What it costs.** Each rewrite shows the model, and the token count if the source reports one; retries are not included. The Codex and Antigravity CLIs can add more than ten thousand tokens per call; the menu marks them “Costly”.

**The button is gone after an Orca update.** The page may have changed. Please [open an issue](https://github.com/arrry-07/orca-prompt-booster/issues) with your Orca version.

## Privacy

- No analytics and no server of its own. Text goes only to the model source you pick.
- Always sent: the draft and the custom rewrite instructions you saved in the panel.
- Project facts (on by default): rule files such as `AGENTS.md` and `CLAUDE.md`, names of top-level files and folders, the tech stack and scripts, the Git branch, names of changed files, and your operating system. One switch turns all of them off.
- Recent chat turns are off by default; turn them on under project context to send up to the configured turn and character limits (16,000 characters by default).
- Global rules from your home folder, such as `~/.claude/CLAUDE.md`, are a separate switch and off by default.
- If you set a fallback model, it receives the same text when the main one fails.
- Common key and token formats are masked before sending, and `.env` is never read. Masking works by pattern and can miss things.
- API keys stay in Orca's encrypted plugin storage. They are never logged or passed to the page. Moving a source to another host removes its saved key.
- The Antigravity CLI keeps one entry in its own history for each rewrite.

## Development

No third-party dependencies; Orca runs the TypeScript source directly.

```sh
orca plugin types .          # write the type definitions
orca plugin test .           # run the tests; the UI tests need Chrome or Edge
orca plugin check .          # validate the manifest and render the panel
node tools/shoot.ts out      # screenshots of every state
node tools/assets.ts         # redraw assets/
```

[DESIGN.md](DESIGN.md) (Chinese) covers the structure and what we learned about Orca's page. Issues and pull requests are welcome; please add a test when you change behavior.

## License

[MIT](LICENSE). Small parts are adapted from [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) (MIT); see [NOTICE](NOTICE).
