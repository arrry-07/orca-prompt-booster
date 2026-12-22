# Prompt Booster for Orca

**English** | [简体中文](README.zh-CN.md)

A prompt enhancer built for [Orca](https://github.com/stablyai/orca). It adds a button beside Send in the chat box: press it, pick a level, and your draft is rewritten in place. Press again to undo. **It never sends anything for you.**

![The three rewrite levels above a chat draft](assets/cover.png)

The interface follows Orca's language: Chinese when Orca is in Chinese, English otherwise. Questions and rewrites come back in the language of your draft. This is a community plugin, not affiliated with Stably.

## Three levels

Each press opens three cards above the chat box. Click one, press `1` `2` `3`, or use the arrow keys and Enter. `Esc` cancels.

| Level | What it does | Does it add anything? |
| --- | --- | --- |
| Light | Tidies wording, fixes typos, settles changes of mind | No |
| Medium | Makes the task, the place and the limits clear | One to three key points, only when the draft is vague |
| Detailed | Writes a structured request, with acceptance criteria when useful | Edge cases and checks; open decisions are listed to confirm first |

A short draft that is already clear stays short at every level. To always use one level, tick “Always use this, don’t ask”.

### Before and after

Real output from `gpt-6.3-astra`; other models will word things differently.

**Short and clear:** `fix the typo in the readme title`

| Level | Result |
| --- | --- |
| Light | Fix the typo in the README title. |
| Medium | Fix the typo in the README title. |
| Detailed | Correct the typo in the README title. Limit the change to the misspelled text in the title. |

**Short and vague:** `exports are super slow, make it faster`

| Level | Result |
| --- | --- |
| Light | Exports are very slow. Make them faster. |
| Medium | Find the bottlenecks slowing down exports and optimize them to reduce export time. |
| Detailed | Investigate why exports are slow and optimize the export process.<br><br>- Trace the existing export flow and identify where most of the time is spent.<br>- Prioritize changes that address the actual performance bottlenecks.<br>- Reduce the end-to-end time from initiating an export to having the exported file ready.<br>- Preserve the existing export format, content, and correctness.<br><br>Verify the improvement by comparing export times before and after the changes using the same data and export settings. |

**A change of mind:** `Add dark mode to the settings page, no wait, just follow the system theme`

| Level | Result |
| --- | --- |
| Light | Make the settings page follow the system theme. |
| Medium | Make the settings page automatically follow the system’s light or dark theme without adding a manual toggle. |

The [Chinese README](README.zh-CN.md) has a longer spoken example.

## What else it does

- **Asks before it writes.** When something only you know would change the result, a popup offers choices. At most three questions, and you can type your own answer or skip. The light level never asks.
- **Understands references.** “The second option you just gave” is replaced with what the chat actually said.
- **Loses nothing.** Images and file references in the draft are kept as they are. If the model drops one, nothing is written.
- **Leaves your typing alone.** If you edit the draft meanwhile, the result waits until you take it. Switching chats never puts it in the wrong one.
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

The default is `haiku` through your local Claude Code, which works if you are signed in. To change it, use the small arrow beside the button, or the Prompt Booster panel in the right sidebar.

## Troubleshooting

**No button, and the status bar says “Booster: reopen Orca”.** Orca was started without the flag. A restart after an automatic update often drops it. Quit completely and use the shortcut again.

**Where it doesn't work.** Terminal inputs and the mobile app. Commands that start with `/` are never rewritten.

**What it costs.** Each rewrite shows the model, and the token count if the source reports one; retries are not included. The Codex and Antigravity CLIs can add more than ten thousand tokens per call; the menu marks them “Costly”.

**The button is gone after an Orca update.** The page may have changed. Please [open an issue](https://github.com/arrry-07/orca-prompt-booster/issues) with your Orca version.

## Privacy

- No analytics and no server of its own. Text goes only to the model source you pick.
- Always sent: the draft, your answers to its questions, and the extra instructions you saved in the panel.
- Recent chat turns are sent when the draft refers to them or is long. You can turn this off or make it always on.
- Medium and detailed also send project facts: rule files such as `AGENTS.md` and `CLAUDE.md`, names of top-level files and folders, the tech stack and scripts, the Git branch, names of changed files, and your operating system. One switch turns all of them off.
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
