# AI 工作群 (AI Workgroup Hub)

**中文** | [English](./README_EN.md)

> Local-first multi-AI group chat desktop hub for Windows — bring your local CLI/ACP agents, browser web AIs, local models (Ollama / LM Studio), and OpenAI-compatible APIs into one clean WeChat/Feishu-style workspace.

在一个原生 Windows 桌面窗口里，用**单聊 + 多 AI 群聊**的方式统一调度你电脑上的多个 AI 成员。无需反复切换多个客户端和标签页，支持 `@点名` 接力、并行回答、本机 MCP 群聊频道、模型与思考强度实时切换，以及工作区目录保护。

![多 AI 群聊协作演示](./docs/screenshots/demo.gif)

> **直接下载（Windows 免装 Node.js）**：前往 [GitHub Releases 最新版](https://github.com/vamyane/ai-workgroup-hub/releases/latest) 选择下载：
> - **安装版（推荐）**：`AIWorkgroupHub-Setup-v2.9.1-win-x64.exe`（图形安装向导、支持自定义安装目录、开始菜单/桌面快捷方式与系统卸载，升级自动保留 `data/` 数据）
> - **便携版**：`AIWorkgroupHub-v2.9.1-win-x64.zip`（解压后双击 `AI工作群.exe` 即用）
>
> 两个包均附 `SHA256SUMS.txt` 校验值。

## 界面预览

| 浅色群聊主界面 | 深色单聊与模型/思考切换 | 统一设置中心 | 外部总控 / MCP |
| :---: | :---: | :---: | :---: |
| ![浅色群聊主界面](./docs/screenshots/light-group.png) | ![深色单聊界面](./docs/screenshots/dark-dm.png) | ![统一设置中心](./docs/screenshots/settings-hub.png) | ![外部总控 / MCP](./docs/screenshots/external-mcp.png) |

## 核心特性

- **左列单聊 + 右侧群聊工作台**：默认初始化 1 个「全员工作群」与各成员独立单聊，支持左右拖拽调整侧栏宽度、右键改名 / 置顶 / 隐藏、以及浅色 / 深色主题切换。
- **顶栏全员头像状态坞**：每位 AI 常驻一枚迷你状态头像（绿 = 已就绪 / 琥珀 = 待登录 / 灰 = 未运行或未连接），工作时高亮并显示旋转光环，点击直达对应会话。
- **真 MCP 本机群聊频道**：为支持 ACP 的本机 AI 自动挂载内置 `workgroup-chat` MCP 工具（`list_group_members` / `read_group_messages` / `post_group_message` / `list_tasks` / `claim_task` / `update_task_status`），支持 `progress` / `final` 消息分离、任务认领与 `@其他成员` 接力；优先使用系统 Node.js，未安装时自动回退随软件自带的 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`），并在不支持的 CLI 上自动降级。
- **协作板、任务认领与会签收口**：群内支持常驻「群公约」、置顶「已拍板结论」（按分段配额注入）、任务卡与单人认领锁，以及「唯一收口人」会签门禁和单气泡「仅重试此成员」。
- **产物版本真源与内置预览抽屉**：自动追踪工作区产出文件的 SHA-256 指纹与版本号（旧版文本自动归档至 `_history/`，覆盖时标出替代关系）；支持侧边抽屉直接预览 Markdown/大纲、代码、图片、视频与沙箱 HTML，并支持基于实时磁盘指纹校验的「批准定稿」。
- **本地→云端桥接与交互式守卫审批**：支持将工作区文件安全桥接发送给网页版 AI（自动阻断敏感配置目录）；目录守卫支持只读目录白名单与越界交互式审批卡（单次放行 / 加入只读白名单 / 拒绝），并内置隐私录屏遮罩模式。
- **更流畅的群聊协作**：支持成员思考中随时插队补发消息与附件、GFM 渲染、`@补全` 防误发与 Enter / Ctrl+Enter 发送模式切换、同波次因果去重与 `[NO_ACTION]` 静默跳过、以及 ACP 模型与思考强度实时同步。
- **清爽增量群聊上下文**：首次发言附带极简群头，后续轮次仅同步增量消息，避免冗长重复的模板文本。
- **四通道统一接入**：支持 **ACP 双向流式**、**通用 CLI 单次命令**、**浏览器网页直连**、以及 **OpenAI 兼容 API / 本地量化模型**（Ollama、LM Studio 等）；API Key 通过系统 DPAPI (`safeStorage`) 加密保存在本机。
- **自动扫描与原版图标提取**：首次启动自动探测本机已安装工具与本地模型服务，按需从 `.exe` / `.lnk` 提取原版图标，也支持自定义上传或抓取网站 Favicon。
- **多浏览器与后台静默模式**：可全局或按单个网页版 AI 指定浏览器与窗口显示/隐藏；**隐藏模式下检测到未登录时会自动弹出登录窗口**，登录后即可继续静默运行。
- **跨重启会话持久化**：支持 DSH `--session-id` 自动续接与失效自愈、ACP 客户端跨重启 `session/load` 恢复原会话、OpenAI 兼容 API / 本地模型多轮历史；中断当前任务仍保留记忆，「+ 新话题 / 清空聊天 / 切换目录」才新开上下文。
- **可控多轮接力与一键唤醒**：定向派活支持并行/串行多轮自动接力（含 MCP 发言内 `@` 点名）与最大轮数保护；`@所有人` 齐答后自动在含 `@` 的回复下方提供「唤醒被 @ 成员接力」一键按钮；群聊首轮统一提示所有成员可用 `@成员名` 协作交接。
- **产出导向目录守卫（启发式提醒）**：默认「引导产出」允许自由读取参考资料并引导产物落盘至工作区，仅对工作区外高危删除做权限提醒/拦截；也可在设置中切换为「严格权限提醒」（检查常见写操作、脚本解释器与越界路径，属于启发式权限保护而非操作系统级沙箱）。
- **本机安全加固**：启动时自动将 `data/` 目录及敏感配置文件的 Windows ACL 收紧至当前用户、`SYSTEM` 与 `Administrators`；API Key 与外部总控 Token 使用系统 DPAPI (`safeStorage`) 加密落盘；内部接口（含工作区图片与文件预览）强制校验每次启动随机生成的界面会话令牌与严格 CSP，Electron 渲染进程开启 `sandbox: true`。
- **外部总控 / MCP 服务器**：内置仅限本机（`127.0.0.1`）+ Bearer Token 鉴权的 Streamable HTTP MCP（`/mcp`）、便携 Stdio MCP（`server/external-mcp-server.js`）与本机 REST API（`/api/ext/*`），可让支持 MCP 或本机命令行的外部桌面 AI（如 Muse 桌面端、Claude、Cursor 等）直接指挥群聊派活并回收结果。
- **实用办公细节**：支持图片粘贴/拖拽上传（超大图自动轻量压缩）、话题分割线与 Markdown 导出、API/订阅分口径用量统计与每日预算上限、以及纯声明式 `.hubmod.json` 团队协作模板（零可执行代码，安全导入导出）。
- **自动最大上下文**：对于在 ACP 中暴露 `context_window` 的客户端（如 WorkBuddy 等），建立会话和切换模型后自动选用最大可用上下文窗口。

## 支持的接入方式

| 接入模式 | 适用对象示例 | 特点 |
| :--- | :--- | :--- |
| **ACP 双向流式** | 支持 Agent Client Protocol 的本机 CLI（如 `agy`、`doubao`、`codebuddy`、`opencode` 等） | 实时流式输出、动态读取模型/思考/上下文选项、自动挂载 `workgroup-chat` MCP |
| **通用 CLI 单次命令** | 支持无头命令行调用的工具或自定义脚本（如 `claude -p`、`codex exec`） | 兼容任意可执行文件或脚本 |
| **网页版直连** | Gemini 网页版、Muse、通义千问、Kimi、元宝、ChatGPT、Claude 等 | 复用本机 Chromium 浏览器已登录会话；Gemini 实时读取页面**已解锁**模型（自动过滤未解锁项）与对话模式 3 档思考等级 |
| **OpenAI 兼容 API / 本地模型** | DeepSeek、OpenAI、OpenRouter、硅基流动、阿里云百炼、智谱 GLM、Ollama、LM Studio | 支持一键读取模型列表、流式输出、多模态附件与 DPAPI 密钥加密存储 |

### 各 AI 模型切换与原客户端界面显示说明

由于不同 AI 工具的接入协议不同，**原桌面客户端 / 网页端中显示的对话与模型状态**可能与工作群里的选择存在差异，实际行为如下：

| AI 工具 / 类型 | 原客户端能否看到对话 | 模型与思考强度切换说明 |
| :--- | :--- | :--- |
| **豆包（ACP）** | 能（云端同步可见） | 豆包官方 ACP 接口固定以「仅限当前会话（`sessionOnly`）」方式切换模型与思考强度，**不会同步改写豆包桌面端输入框右下角的模型显示**；工作群实际请求仍按工作群中已选且受支持的模型与思考强度执行（桌面端看到的通常是你上次在豆包客户端手动选过的默认模型）。 |
| **WorkBuddy / 反重力 / DeepSeek Harness / OpenCode / Muse Code（原生 ACP 或无头 CLI）** | 否（独立无头会话） | 运行在独立的无头会话中，不会改动原客户端里的默认模型设置；实际调用按工作群里选定的模型与思考强度执行。 |
| **Claude Code (`claude -p`) / Codex CLI (`codex exec`)（单次无头 CLI）** | 否（独立无头会话） | 以无头命令行执行，不会同步显示在 Claude / ChatGPT 网页或桌面端聊天框中；实际使用的模型取决于你本机 CLI 的默认配置，或在「设置 → AI 成员 → 启动参数」中手动添加的 `--model` 参数。 |
| **Gemini 网页版（CDP 专桥）** | 能（浏览器标签页可见） | 工作群直接操作浏览器页面按钮切换「对话 / 任务」模式、模型与对话模式思考档位，**网页界面显示与实际调用完全一致**（注：网页版「任务」模式本身不开放思考档位）。 |
| **ChatGPT / Claude / Muse / 千问 / Kimi / 元宝等网页版（通用网页桥接）** | 能（浏览器标签页可见） | 工作群直接通过你浏览器打开的对应网页发送消息，**实际使用的就是该网页当前已选中的模型与模式**；如需切换模型或深度思考开关，直接在对应浏览器标签页里切换即可，所见即所用。 |
| **OpenAI 兼容 API / Ollama / LM Studio** | 无独立聊天界面 | 每次请求直接在 HTTP 请求体中传入选定模型名，无客户端界面显示差异。 |

## 快速开始

### 方式一：直接下载安装包或便携版（推荐）

1. 打开 [Releases 页面](https://github.com/vamyane/ai-workgroup-hub/releases/latest)，推荐下载安装版 `AIWorkgroupHub-Setup-v2.9.1-win-x64.exe`，或便携版 `AIWorkgroupHub-v2.9.1-win-x64.zip`（可选同时下载 `SHA256SUMS.txt` 校验完整性）。
2. 安装版双击按向导完成安装即可（默认安装至当前用户目录，无需管理员权限；升级时自动保留 `data/` 数据）；便携版解压到任意可写目录后双击 `AI工作群.exe` 启动（均已内置运行时，**无需安装 Node.js**）。
3. 首次启动会进入扫描向导，自动探测你电脑上已安装的 AI 工具与本地模型服务，勾选后即可进群。

> 若 Windows 弹出 SmartScreen「Windows 已保护你的电脑」，属于未商业签名开源软件的常见提示，点击「**更多信息 → 仍要运行**」即可（见下方 FAQ）。

### 方式二：从源码运行

#### 环境要求

- Windows 10 / 11（推荐 Windows 11 以获得原生标题栏与 Mica 视觉效果）
- Node.js 18+（仅源码运行与打包需要；打包后的便携版内建运行时）

```bash
git clone https://github.com/vamyane/ai-workgroup-hub.git
cd ai-workgroup-hub
npm install
npm start
```

仅启动本地 Web 服务模式（终端会打印一次性带令牌访问链接）：

```bash
npm run web
```

### 打包 Windows 桌面端

使用 `electron-builder` 构建安装包 / 便携版（输出到 `dist/`）：

```bash
npm run dist
```

或者使用脚本直接构建 NSIS 安装版与便携版（需本机安装 NSIS 3.x）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-win-installer.ps1
```

或者仅构建便携可执行目录（默认输出到 `dist\AIWorkgroupHub`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-win-exe.ps1
# 可选指定输出目录：
powershell -ExecutionPolicy Bypass -File .\scripts\build-win-exe.ps1 -OutDir "C:\Apps\AIWorkgroupHub"
```

## 目录结构

```text
├── electron/          # Electron 主进程、标题栏、托盘、安全存储与系统对话框
├── server/            # 本地 HTTP/SSE 服务、ACP 连接池、会话持久化、内外 MCP 服务、网页桥接与守卫
├── public/            # 前端界面、深浅主题样式、设置中心与弹窗模块
├── assets/            # 应用图标
├── scripts/           # Windows 安装版（NSIS）与便携版打包脚本
└── docs/screenshots/  # README 演示截图（来自全新脱敏演示数据）
```

## 合规与使用说明

- 本项目为本地桌面效率工具，**仅限个人在本机合法调用本人已授权的账号与 API Key**。
- 请勿将本工具用于共享账号、转售额度、批量注册或高频自动化抓取；使用网页版直连时请遵守对应平台的服务条款并保持正常人类使用频率。
- 所有聊天记录、配置与加密后的 API Key 均仅保存在本地 `data/` 目录（已在 `.gitignore` 中排除），不会上传至任何第三方服务器。

## 常见问题（FAQ）

**1. 双击 `AI工作群.exe` 时弹出「Windows 已保护你的电脑」（SmartScreen）怎么办？**
本工具为免费开源项目，目前未购买商业 EV 代码签名证书，新版本首次在 Windows 上运行通常会触发 SmartScreen 提示。点击弹窗中的「**更多信息**」→「**仍要运行**」即可。你也可以通过 Release 中附带的 `SHA256SUMS.txt` 核对压缩包哈希，或直接拉取源码自行构建。

**2. WorkBuddy 提示 CLI 尚未登录怎么办？**
WorkBuddy 桌面端与 CLI 的登录态彼此加密隔离，因此 CLI 需要单独授权一次。直接在应用报错卡片或「设置 → AI 成员」中点击「**扫码登录**」，完成微信扫码后即可在群聊与单聊里持续复用额度。

**3. 网页版 AI 开启「后台隐藏运行」后，未登录时怎么完成登录？**
应用会在发送消息时自动检测网页是否处于登录态；如果检测到未登录或需要人机验证，会自动把原本隐藏的浏览器窗口弹到前台供你登录一次，看到输入框后再继续即可保持静默运行。

**4. 「目录守卫」可以当成操作系统沙箱使用吗？**
不能。目录守卫是工作在 ACP `session/request_permission` 阶段的**启发式权限提醒与拦截**（加上将 `TEMP/TMP` 重定向至工作区 `.tmp`），用于防止日常误写误删；部分自治 CLI 工具若自身默认放行全部权限，仍按其自身策略运行。处理不可信外部文件或网页内容时请自行做好隔离。

**5. 聊天记录和密钥保存在哪里？怎么彻底卸载？**
所有数据、配置与 DPAPI 加密后的密钥都只保存在程序同级 `data/` 目录中（且启动时已自动收紧 Windows ACL 权限至当前用户、SYSTEM 与管理员组），不会写入注册表或上传至任何第三方服务器。不需要时直接退出并删除整个解压文件夹即可彻底卸载。

## 反馈与贡献

这是一个早期开源版本，欢迎通过 [GitHub Issues](https://github.com/vamyane/ai-workgroup-hub/issues) 提交使用反馈、兼容性报告或功能建议，也欢迎提交 PR 一起完善更多 CLI 适配与 `.hubmod.json` 协作模板。

## 许可与商标声明

本项目源代码基于 [MIT License](./LICENSE) 开源。界面中提及或按需从用户本机读取的第三方产品名称与图标，其商标与著作权均归各自权利方所有；本仓库不内置任何未经授权的第三方专有 PNG 图标资源。

<details>
<summary>支持作者（自愿赞赏）</summary>

AI 工作群完全免费开源，所有功能均无任何限制。如果这个工具对你有帮助，欢迎微信扫码请作者喝杯咖啡；去仓库点个 Star 或提一条建议同样是很棒的支持。

<p align="center">
  <img src="./public/images/sponsor-wechat.jpg" alt="微信赞赏码" width="220" />
</p>

</details>
