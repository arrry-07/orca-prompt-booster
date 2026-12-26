# 提示词增强 · Orca 插件

[English](README.md) | **简体中文**

专门为 [Orca](https://github.com/stablyai/orca) 开发的提示词增强插件，行为严格对齐 `agy-powertools` 的单步整理模式。在聊天框的发送键旁加一个按钮：点一下（或按 `Alt+Shift+E`），草稿原地整理清楚；再点一下还原。**从不自动发送。**

![聊天框发送键旁的提示词增强按钮](assets/zh/cover.png)

非官方插件，与 Stably 无关。

## 行为特点

- **不设档位、不追问**：点一下直接整理为更清晰、可直接发送的提示词，不额外扩写或擅自添加未提及的技术方案、实现步骤或新要求。
- **按复杂度适度整理**：清楚的短句只做轻度润色；复杂或零散的草稿才会做结构化整理。
- **原样保留关键细节**：标识符、路径、符号名、命令、报错文本、URL、斜杠命令、数字、上限，以及图片和文件引用都原样保留；占位符对不上时不写入。
- **不抢草稿**：处理中你改了草稿，结果会先等着，由你决定用不用。切到别的聊天也不会写错地方。
- **按具体目标模型差异化改写**：自动识别 Orca 输入框当前选中的具体目标模型（或草稿里显式点名的型号），内置与 [model-prompt-profiles](https://github.com/arrry-07/model-prompt-profiles) 同步的 9 套独立型号档案（`DeepSeek-V4.1-Flash`、`GPT-6.3 Astra`、`GPT-6.2 Sol`、`Kimi-K3.2-Flash`、`Kimi-K3.1-Pro`、`MiniMax-M4`、`Gemini 4 Neon`、`Gemini Helium`、`Gemini 4 Carbon`），严格防跨代串配（如 `GPT-5` 不会误套 `GPT-6.2 Sol`），并支持通过环境变量 `MODEL_PROMPT_PROFILES` 或面板自定义路径热读取外部 `profiles.json`。
- **「模型适配」专属设置页签**：支持配置目标模型匹配模式（自动 / 关闭 / 强制指定型号）、未识别时的回退策略、改写强度（轻度 / 均衡 / 深度结构化）、输出详略（精简 / 适中 / 详尽）、是否保留原始格式、是否追加模型专属行为约束及自定义 `profiles.json` 路径，并实时展示最近一次模型识别命中结果。
- **自选模型**：本机的 Claude Code、Codex、Antigravity（`agy`），[Magpie](https://github.com/yetone/magpie) 网关，以及自己填的 OpenAI 兼容、Anthropic、Gemini 接口。可设备用模型。
- 支持深浅色、窄窗口、并排聊天和快捷键（默认 `Alt+Shift+E`）。

## 安装

需要 Orca 1.4.318 或更新版本。在 Windows 11 上实测；macOS 和 Linux 没有测过。

### 1. 装插件

Orca 里打开 **Settings → Plugins → Add plugin → From a Git URL…**，填：

```
https://github.com/arrry-07/orca-prompt-booster
```

或者用命令行。第一次会列出它要的权限，并给出带 `--approve` 的完整命令：

```sh
orca plugin install arrry-07/orca-prompt-booster
```

在 Orca 的社区目录里搜不到它：目录规定，收录的插件不能往 Orca 自己的页面里加代码，而目前只有这样才能在聊天框里放按钮。

### 2. 让 Orca 带调试端口启动

Orca 目前没有给插件开放聊天输入框，所以这个插件通过 Electron 自带的调试端口，把按钮加到页面上。它不修改 Orca 的任何文件，但需要你在启动时加一个参数：`--remote-debugging-port=0`。

> [!WARNING]
> 打开后，**这台电脑上的任何程序**都能通过这个端口读取和操作 Orca 窗口，包括聊天内容。端口只监听本机（127.0.0.1），外网连不进来。多人共用的电脑不建议使用；不能接受就不要装。

等 Orca 向插件开放聊天输入框（[stablyai/orca#44069](https://github.com/stablyai/orca/issues/44069)），这个插件会改用官方接口，不再需要这个参数。

- **Windows**：右键 Orca 快捷方式 → 属性 → 在“目标”末尾加一个空格和 `--remote-debugging-port=0`。
- **macOS**（未实测）：`open -a Orca --args --remote-debugging-port=0`
- **Linux**（未实测）：在启动命令末尾加 `--remote-debugging-port=0`。

然后完全退出 Orca（托盘图标也要退出），再从改好的快捷方式打开。

### 3. 选模型

默认用本机 Claude Code 的 `haiku`，登录过就能直接用。如果未安装 Claude Code，可点按钮旁的小箭头或打开右侧边栏的“Prompt Booster · 提示词增强”面板，改选本机 Codex、Antigravity（`agy`）、Magpie 网关或自定义 API 来源。

## 常见问题

**按钮没有出现，状态栏显示“增强: 需重开”**：Orca 不是带参数启动的。自动更新后的重启常会丢掉参数，请完全退出，再从改好的快捷方式打开。

**哪些地方不能用**：终端里的输入框、手机端。`/` 开头的命令不会改写。

**会花多少额度**：每次结束后会显示用了哪个模型；来源提供用量时也显示 token 数，不含重试。Codex 和 Antigravity 的命令行每次可能自带一万多 token，菜单里标着“开销大”。

**界面是什么语言**：跟随 Orca。Orca 是中文，插件就是中文；其他语言一律显示英文。草稿用什么语言写，结果就是什么语言。

**Orca 更新后按钮不见了**：页面结构可能变了，请[提 issue](https://github.com/arrry-07/orca-prompt-booster/issues)并附上 Orca 版本号。

## 隐私

- 没有统计，没有自己的服务器。内容只发给你选的模型来源。
- 一定会发送：草稿，以及你在面板里填的“自定义改写偏好”。
- 项目信息（默认开启）：`AGENTS.md`、`CLAUDE.md` 等规则文件，顶层文件和文件夹名，技术栈和脚本名，Git 分支和改动的文件名，以及操作系统。一个开关全部关掉。
- 最近对话上下文默认关闭；开启项目信息后可手动开启，默认上限 16,000 字（优先保留最新回复）。
- 主目录下的全局规则（如 `~/.claude/CLAUDE.md`）由另一个独立开关控制，默认不带。
- 设了备用模型的话，主用失败时，同样的内容会发给备用。
- 发送前会遮住常见格式的密钥和令牌，不读 `.env`。遮盖靠规则匹配，不保证万无一失。
- API 密钥只存在 Orca 的加密存储里，不写日志，也不会传给页面。来源换到别的网站时，已存的密钥会删掉。
- 用 Antigravity 命令行改写时，它会在自己的会话历史里留下一条记录。

## 开发

没有第三方依赖，Orca 直接运行 TypeScript 源码。

```sh
orca plugin types .          # 生成类型定义
orca plugin test .           # 跑测试，界面测试需要 Chrome 或 Edge
orca plugin check .          # 校验清单和面板
node tools/shoot.ts out      # 各种状态的截图
node tools/assets.ts         # 重新生成 assets/
```

结构和踩过的坑见 [DESIGN.md](DESIGN.md)。欢迎提 issue 和 PR；改了行为请带上测试。

## 许可证

[MIT](LICENSE)。少量代码改写自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（MIT），见 [NOTICE](NOTICE)。
