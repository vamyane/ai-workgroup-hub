# AI 工作群 (AI Workgroup Hub)

> Local-first multi-AI group chat desktop hub for Windows — bring your local CLI/ACP agents, browser web AIs, local models (Ollama / LM Studio), and OpenAI-compatible APIs into one clean WeChat/Feishu-style workspace.

在一个原生 Windows 桌面窗口里，用**单聊 + 多 AI 群聊**的方式统一调度你电脑上的多个 AI 成员。无需反复切换多个客户端和标签页，支持 `@点名` 接力、并行回答、本机 MCP 群聊频道、模型与思考强度实时切换，以及工作区目录保护。

![浅色群聊主界面](./docs/screenshots/light-group.png)

## 界面预览

| 深色单聊与模型/思考切换 | 统一设置中心 | 外部总控 / MCP |
| :---: | :---: | :---: |
| ![深色单聊界面](./docs/screenshots/dark-dm.png) | ![统一设置中心](./docs/screenshots/settings-hub.png) | ![外部总控 / MCP](./docs/screenshots/external-mcp.png) |

## 核心特性

- **左列单聊 + 右侧群聊工作台**：默认初始化 1 个「全员工作群」与各成员独立单聊，支持左右拖拽调整侧栏宽度、右键改名 / 置顶 / 隐藏、以及浅色 / 深色主题切换。
- **顶栏全员头像状态坞**：每位 AI 常驻一枚迷你状态头像（绿 = 就绪 / 琥珀 = 待登录 / 灰 = 未连接），工作时高亮并显示旋转光环，点击直达对应会话。
- **真 MCP 本机群聊频道**：为支持 ACP 的本机 AI 自动挂载内置 `workgroup-chat` MCP 工具（`list_group_members` / `read_group_messages` / `post_group_message`），允许 AI 主动读/发群消息并 `@其他成员` 接力；优先使用系统 Node.js，未安装时自动回退随软件自带的 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`），并在不支持的 CLI 上自动降级。
- **清爽增量群聊上下文**：首次发言附带极简群头，后续轮次仅同步增量消息，避免冗长重复的模板文本。
- **四通道统一接入**：支持 **ACP 双向流式**、**通用 CLI 单次命令**、**浏览器网页直连**、以及 **OpenAI 兼容 API / 本地量化模型**（Ollama、LM Studio 等）；API Key 通过系统 DPAPI (`safeStorage`) 加密保存在本机。
- **自动扫描与原版图标提取**：首次启动自动探测本机已安装工具与本地模型服务，按需从 `.exe` / `.lnk` 提取原版图标，也支持自定义上传或抓取网站 Favicon。
- **多浏览器与后台静默模式**：可全局或按单个网页版 AI 指定浏览器与窗口显示/隐藏；**隐藏模式下检测到未登录时会自动弹出登录窗口**，登录后即可继续静默运行。
- **跨重启会话持久化**：支持 DSH `--session-id` 自动续接与失效自愈、ACP 客户端跨重启 `session/load` 恢复原会话、OpenAI 兼容 API / 本地模型多轮历史；中断当前任务仍保留记忆，「+ 新话题 / 清空聊天 / 切换目录」才新开上下文。
- **可控多轮接力与一键唤醒**：定向派活支持并行/串行多轮自动接力（含 MCP 发言内 `@` 点名）与最大轮数保护；`@所有人` 齐答后自动在含 `@` 的回复下方提供「唤醒被 @ 成员接力」一键按钮；群聊首轮统一提示所有成员可用 `@成员名` 协作交接。
- **产出导向目录守卫**：默认「引导模式」允许自由读取参考资料并引导产物落盘至工作区，仅拦截工作区外高危破坏操作；也可在设置中按需切换为「严格模式」。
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

## 快速开始

### 环境要求

- Windows 10 / 11（推荐 Windows 11 以获得原生标题栏与 Mica 视觉效果）
- Node.js 18+（仅源码运行与打包需要；打包后的便携版内建运行时）

### 从源码运行

```bash
git clone https://github.com/vamyane/ai-workgroup-hub.git
cd ai-workgroup-hub
npm install
npm start
```

仅启动本地 Web 服务模式：

```bash
npm run web
```

### 打包 Windows 桌面端

使用 `electron-builder` 构建安装包 / 便携版（输出到 `dist/`）：

```bash
npm run dist
```

或者使用便携脚本直接打包可执行目录（默认输出到 `dist\AIWorkgroupHub`）：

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
├── scripts/           # Windows 便携打包脚本
└── docs/screenshots/  # README 演示截图（来自全新脱敏演示数据）
```

## 合规与使用说明

- 本项目为本地桌面效率工具，**仅限个人在本机合法调用本人已授权的账号与 API Key**。
- 请勿将本工具用于共享账号、转售额度、批量注册或高频自动化抓取；使用网页版直连时请遵守对应平台的服务条款并保持正常人类使用频率。
- 所有聊天记录、配置与加密后的 API Key 均仅保存在本地 `data/` 目录（已在 `.gitignore` 中排除），不会上传至任何第三方服务器。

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
