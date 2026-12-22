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

- 按钮在发送键旁，只放图标。状态：空闲 → 选力度 → 处理中（再点取消）→ 可还原。失败时草稿不变。
- 选力度的弹窗默认每次都出，焦点在上次选的那档；勾选“不再问”后写入设置 `level`。弹窗打开期间改了草稿，以选定那一刻的内容为准。
- 处理中改了草稿或切了聊天：不覆盖，结果留给原聊天，由用户决定用不用。
- 缺少只有用户知道、又影响结果的信息时弹窗提问，最多 3 题，答完只改写一次，不连环追问。
- 图片、引用等特殊节点换成 `⟦n⟧` 再改写，写回时原样放回；丢失或重复先让同一模型重试一次，仍不对就不写入。
- `/` 开头的命令不改写，中文输入法组字时不触发。

## 3. 三档力度

提示词在 `src/prompt.ts`：共用的“还原意图”和“不许擅自添加”，加上所选档位的一段，再加提问和输出规则。

| 档位 | 提问 | 项目信息 | 字数上限（`max_chars`） |
| --- | --- | --- | --- |
| `light` | 不问 | 不带 | 原文 +20 字或 1.2 倍，取大 |
| `medium` | 可以问 | 带 | 原文 +80 字或 2 倍，取大，另加回答的长度 |
| `detailed` | 可以问 | 带 | 不限 |

改提示词时，至少用这几类草稿对比三档：清楚的一句话、含糊的一句话、口语长需求（含改口）、英文。清楚的短句在前两档不应变长。项目规则只用来理解草稿，不能抄进结果。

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
- `src/prompt.ts` 是写给模型的，只有中文；模型按草稿的语言回答。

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
- 发布：改 `orca-plugin.json` 的 `version` 和 `CHANGELOG.md` → 测试 → 提交 → 推送同名标签 `vX.Y.Z`。`orca plugin install` 和自动更新都认最新的标签，发过的标签不要移动。
