# 设计说明

给维护者看的：为什么这样做、代码在哪、Orca 页面有哪些已核实的事实。使用方法见 [README](README.zh-CN.md)。

## 1. 路线

Orca 没有给插件开放聊天输入框，所以：Orca 以 `--remote-debugging-port=0` 启动 → 插件 worker 经 DevTools 协议把 `page/` 注入页面 → 页面与 worker 用 `Runtime.addBinding` 通信。不改 Orca 的源码和安装文件。

- 端口：先读用户数据目录里的 `DevToolsActivePort`；失效时在 Windows 上查 Orca 进程监听的端口（`src/cdp.ts`）。
- 没有端口：状态栏提示怎么重开，不自动重启 Orca。
- 页面刷新、新开窗口后自动重新注入；断线自动重连，失败间隔逐步拉长（`src/bridge.ts`）。
- 进不了官方社区目录：审核明确不收“经调试端口向 Orca 页面注入代码”的插件（先例：NULL-mat/orca-fx#1、La5zY/orca-multi-harness-hub#1）。不要改写代码去绕过检查，仓库也不加 `orca-plugin` 主题。
- 官方接口目前读不到也写不了聊天草稿。盯着 stablyai/orca#44069 和 #48817；一旦开放就改用官方接口、去掉调试端口，再加上主题申请收录。

## 2. 交互

- 按钮在发送键旁，只放图标。状态：空闲 → 处理中（再点取消）→ 可还原。失败时草稿不变。
- 点击或按快捷键（默认 `Alt+Shift+E`）直接发起一次改写，不弹档位选择也不追问。
- 处理中改了草稿或切了聊天：不覆盖，结果留给原聊天，由用户决定用不用。
- 图片、引用等特殊节点换成 `⟦n⟧` 再改写，写回时原样放回；丢失或重复先让同一模型重试一次，仍不对就不写入。
- `/` 开头的命令不改写，中文输入法组字时不触发。

## 3. 提示词与参数（对齐 `agy-powertools`）

与 `agy-powertools` 的 `lib/prompt-enhancer.mjs` 严格对齐：

- 不设档位、不追问，输出纯文本改写结果（不包 JSON 外壳）。
- 系统提示词在 `src/prompt.ts`，严格保留原意图、标识符、路径、命令、数字和边界，不擅自添加未提及的技术方案或实现步骤；简单短句只轻度润色，复杂草稿才做结构化整理。
- 仅在草稿包含 `⟦n⟧` 占位符时追加占位符原样保留规则。
- 输入 JSON 字段为 `user_draft`、`custom_rewrite_instructions`、`workspace_context`、`project_rules`、`user_global_rules`、`recent_conversation`，受总字节上限 `MAX_ENHANCE_INPUT_BYTES = 320_000` 约束（`recent_conversation` 超长保留尾部最新对话）。
- `workspace_context` 与 `project_rules` 受 `projectContext`（默认开）控制；`recent_conversation` 受 `projectContext && history`（默认关）控制；`user_global_rules` 由 `globalRules`（默认关）独立控制。
- 默认 `effort: ''`、`historyMaxChars: 16000`、`temperature: 0.25`、HTTP `maxTokens: 8192`。Anthropic 开启扩展思考时不发送 `temperature`；HTTP 接口对 `effort` 或 `temperature` 报 400/422 拒绝时自动去掉对应参数重试。

改提示词时，至少用这几类草稿验证：清楚的一句话、含糊的一句话、口语长需求（含改口）、英文。清楚的短句不应被拉长或发散。

## 4. 代码

| 文件 | 职责 |
| --- | --- |
| `src/protocol.ts` | 全部共享类型、默认设置和消息契约，先改这里 |
| `src/main.ts` | 装配：设置、来源、密钥、页面和面板的消息 |
| `src/cdp.ts`、`src/bridge.ts` | 找端口、注入、重连、页面通信 |
| `src/enhancer.ts`、`src/prompt.ts` | 组装请求、解析和校验结果、备用模型 |
| `src/context.ts` | 项目信息、聊天记录裁剪、密钥打码 |
| `src/settings.ts` | 校验存储和页面传来的数据，页面内容一律当不可信 |
| `src/providers/` | HTTP 接口和本机命令行的模型列表与调用 |
| `src/panel.tsx` | 设置面板 |
| `src/i18n.ts` | 中英文切换，见第 5 节 |
| `page/` | 注入页面的按钮、菜单和弹窗，原生 JS 和 CSS |
| `tools/mock.html` | 照着真实输入框做的模拟页面，界面测试和截图都用它 |

只用可擦除的 TypeScript 语法，Orca 和 Node 都能直接运行。

## 5. 中英文

- 跟随 Orca 的界面语言，不另设选项：中文显示中文，其他语言显示英文。
- 两种文字就地写在一起：`t('中文', 'English')`。加文案时两边都要写，界面测试会检查英文界面里有没有漏下的中文。
- 语言来源：页面读 `<html lang>`，变了立即重画；面板读 `env.locale`；后台没有接口，由页面的 `ready` 和面板的 `state.get` 告诉它，并存下来给下次启动时的状态栏用。
- `src/prompt.ts` 是严格对齐 `agy-powertools` 的英文系统提示词；模型按草稿的语言回答，歧义时按当前界面语言兜底。

## 6. 页面事实（Orca 1.4.318，2026-12-22 实测）

- 目标页 `type=page`、`file:///…/renderer/index.html`。输入框是 `[data-native-chat-composer-scope]` 里的 `.ProseMirror`，属性值即聊天 id；元素上的 `.editor` 是 Tiptap 编辑器，`setContent` 后 `commands.undo()` 能还原。
- 特殊节点：`nativeChatFileReference`、`nativeChatImageReference`、`nativeChatSkill`、`nativeChatAgentReference`、`nativeChatBotMention`、`nativeChatSideChat`；换行为段落或 `hardBreak`。
- 工具栏 `[data-terminal][data-compact]` 里最后一个可见按钮是发送/停止键，在它前面插入按钮不会被 React 刷掉。主题类（`light` / `dark`）和语言（`lang`）都在 `<html>` 上。
- 聊天记录从 `[data-native-chat-root]` 的 `__reactFiber$*` 向下遍历，取最长的 `memoizedProps.messages`，只含已加载的部分。`nativeChat.readSession` 对这类会话返回 “Transcript unavailable”，用不了。
- 网关对没开通的模型返回 403，不等于密钥错误；由 `src/providers/types.ts` 的 `modelUnavailable` 统一判断，并自动换备用。
- `agy` 没有“不留会话”的选项，每次改写会在它的会话历史里留一条。

## 7. 开发注意

- 界面测试会启动无头 Chrome，不要和截图同时跑，否则可能超时。单独跑约 13 秒。
- 临时脚本和截图不要放在本目录：开发模式下会触发热重载，从本地文件夹安装时会一起复制进去。
- 同时启用本地版和仓库版会互相替换按钮，只启用一个。
- 发布：改 `orca-plugin.json` 的 `version` 和 `CHANGELOG.md` → 测试 → 提交 → 推送同名标签 `vX.Y.Z`。`orca plugin install` 默认装最新的标签；发过的标签不要移动。
