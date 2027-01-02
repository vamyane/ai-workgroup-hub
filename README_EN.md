# AI Workgroup Hub (AI 工作群)

[中文](./README.md) | **English**

> Local-first multi-AI group chat desktop hub for Windows — bring your local CLI/ACP agents, local models (Ollama / LM Studio), OpenAI-compatible APIs, and Chromium web AIs into one clean Slack/WeChat-style DM + group chat workspace.

Instead of juggling five separate terminals and browser tabs, you keep one native Windows desktop window where every AI appears as a team member in a **direct message** and in **shared group chats** — with `@mention` relay, parallel responses, a built-in `workgroup-chat` MCP channel, cross-restart session persistence, and local-only security hardening.

> **Language note**: The desktop UI is currently in Simplified Chinese. PRs for English i18n and additional CLI adapters are very welcome.

![Multi-AI Group Chat Demo](./docs/screenshots/demo.gif)

> **Windows Downloads (no Node.js required)**: Grab either build from [GitHub Releases](https://github.com/vamyane/ai-workgroup-hub/releases/latest) (both verified in `SHA256SUMS.txt`):
> - **Installer (Recommended)**: `AIWorkgroupHub-Setup-v2.9.2-win-x64.exe` (guided per-user setup, customizable install path, Start Menu/Desktop shortcuts, Add/Remove Programs uninstaller, preserves `data/` on upgrade)
> - **Portable ZIP**: `AIWorkgroupHub-v2.9.2-win-x64.zip` (extract and launch `AI工作群.exe`)

## Screenshots

| Group Chat (Light) | Direct Chat & Model/Effort Controls | Unified Settings Hub | External MCP Controller |
| :---: | :---: | :---: | :---: |
| ![Group Chat Light](./docs/screenshots/light-group.png) | ![Direct Chat Dark](./docs/screenshots/dark-dm.png) | ![Unified Settings Hub](./docs/screenshots/settings-hub.png) | ![External MCP Controller](./docs/screenshots/external-mcp.png) |

## Key Features

- **DM + Group Chat Workspace**: Starts with a first-run local scan wizard, then initializes an all-hands group chat alongside individual DMs. Supports resizable sidebar and composer panes, right-click rename/pin/hide, and Light/Dark themes.
- **Topbar Live Status Dock**: Compact avatar indicators for every member (green = ready, amber = sign-in required, gray = unchecked or offline) with active working rings that jump directly to the busy conversation.
- **Built-in `workgroup-chat` MCP Channel**: ACP-capable local agents automatically receive a scoped local MCP server (`list_group_members`, `read_group_messages`, `post_group_message`, `list_tasks`, `claim_task`, `update_task_status`) with `progress`/`final` message separation so they can inspect context, claim tasks, and `@mention` teammates directly. Falls back to the bundled Electron runtime (`ELECTRON_RUN_AS_NODE=1`) if Node.js is not installed.
- **Collaboration Board & Convergence Gatekeeper**: Group charter, pinned decisions (section-budgeted injection), single-owner task cards, unique summarizer convergence mode, and single-bubble retry.
- **Artifact Version Tracking & In-App Preview Drawer**: Tracks SHA-256 fingerprints and version history (archiving superseded text snapshots under `_history/`), previews Markdown/outline, code, images, video, and sandboxed HTML inline, and supports live-disk-verified artifact approval.
- **Local-to-Web Context Bridge & Smooth Group UX**: Safely bridges workspace files to web AIs while blocking sensitive data directories; supports concurrent message/attachment injection during active runs, GFM rendering, Enter / Ctrl+Enter send mode toggle, causal dedupe, `[NO_ACTION]` silent skip, privacy mask mode, and live ACP model/effort synchronization.
- **Four Integration Transports**:
  - **ACP (Agent Client Protocol)**: Bi-directional streaming, dynamic model/thinking-effort/context-window discovery, and automatic maximum context selection where supported.
  - **One-shot CLI**: Wrap any headless CLI command or script (`claude -p`, `codex exec`, etc.).
  - **Chromium Web Bridge**: Connects to logged-in web UIs (Gemini, Muse, Qianwen, Kimi, Yuanbao, ChatGPT, Claude, etc.) with per-agent browser and show/hide window control. Hidden windows automatically surface when sign-in or human verification is needed.
  - **OpenAI-compatible APIs & Local LLMs**: DeepSeek, OpenAI, OpenRouter, Ollama, LM Studio, and any compatible endpoint with one-click model fetching and multimodal attachment support.
- **Cross-Restart Session Persistence**: Persists ACP `session/load` IDs, DSH `--session-id` (with automatic self-heal when a stale session is missing), and OpenAI-compatible conversation history across app restarts. Stopping a turn preserves context; starting a new topic, clearing history, or switching workspaces starts a fresh window.
- **Controlled `@mention` Relay & One-Click Wakeup**: Targeted mentions support serial or parallel multi-hop relay with a configurable hop cap; `@所有人` / `@all` broadcasts attach a one-click wakeup button whenever a reply mentions specific teammates.
- **External MCP & REST Controller**: Exposes a `127.0.0.1`-only Bearer-authenticated Streamable HTTP MCP endpoint (`/mcp`), a portable stdio MCP bridge (`server/external-mcp-server.js`), and REST endpoints (`/api/ext/*`) so external desktop AIs (Cursor, Claude Desktop, Muse, etc.) can dispatch tasks and collect results.
- **Local Security Hardening**:
  - Synchronous Windows ACL tightening on `data/` and sensitive JSON files (`<current user SID>`, `SYSTEM`, `Administrators`) before loading state.
  - API keys and external controller tokens encrypted with Windows DPAPI via Electron `safeStorage`.
  - Per-session `X-Hub-Ui-Token` authentication across internal APIs including `/api/workspace-image` and `/api/workspace-file` (delivered over IPC in desktop mode; never embedded in HTML), strict CSP (no `script-src 'unsafe-inline'`, no external `img-src`), and Electron `sandbox: true`.
  - Heuristic workspace permission guard with interactive approval cards (allow once / add read-only directory allowlist / deny). Default **Guide** mode redirects temp files to `.tmp` and warns/blocks destructive deletes outside the workspace; optional **Strict** mode checks common write tools, script interpreters, and parent traversals (**not an OS sandbox**).
- **Everyday Workflow Extras**: Clipboard/drag-and-drop image & file attachments, topic dividers with Markdown export, separate API/subscription usage tracking with daily budget caps, auto icon extraction from `.exe`/`.lnk`, and declarative `.hubmod.json` team workflow templates (zero executable code).

### Model Selection & Native Client Display Behavior

Because each AI client exposes a different integration protocol, **conversation visibility and model-picker displays inside the native desktop or web app** can differ from what AI Workgroup Hub actually sends:

| AI Tool / Transport | Visible in Native App? | Model & Thinking-Effort Behavior |
| :--- | :--- | :--- |
| **Doubao (ACP)** | Yes (cloud-synced) | Doubao's ACP server applies model/effort switches with `sessionOnly: true` and intentionally does not update the desktop app's bottom-right model picker. Actual requests use the supported model and effort selected in AI Workgroup Hub even if the desktop UI still displays your previous desktop default. |
| **WorkBuddy / Antigravity / DeepSeek Harness / OpenCode / Muse Code (Headless ACP / CLI)** | No (isolated headless session) | Runs in isolated headless sessions — conversations do not appear in the native desktop UI, and Hub selections apply to the active session without changing your desktop app defaults. |
| **Claude Code (`claude -p`) / Codex CLI (`codex exec`) (One-shot CLI)** | No (isolated headless session) | Runs headlessly (not mirrored to Claude/ChatGPT desktop or web UIs). The active model comes from your local CLI default config or any `--model` flag added under **Settings → AI Members → Args**. |
| **Gemini Web (Dedicated CDP Bridge)** | Yes (browser tab) | Clicks the page's own mode (`Chat`/`Task`), model, and thinking-level controls directly, so the browser UI always matches what is executed (note: Gemini's web Task mode does not expose thinking levels). |
| **ChatGPT / Claude / Muse / Qwen / Kimi / Yuanbao Web (Generic Web Bridge)** | Yes (browser tab) | Sends prompts through the open browser tab directly — the active model and toggle states are whatever you currently select in that web tab (WYSIWYG). |
| **OpenAI-compatible APIs / Ollama / LM Studio** | N/A | Passes the selected model directly in every HTTP request payload. |

## Quick Start

### Option 1: Windows Installer or Portable Build (Recommended)

1. Download `AIWorkgroupHub-Setup-v2.9.2-win-x64.exe` (recommended) or `AIWorkgroupHub-v2.9.2-win-x64.zip` (and optionally `SHA256SUMS.txt`) from [Releases](https://github.com/vamyane/ai-workgroup-hub/releases/latest).
2. Run the setup wizard (per-user install, no admin required, preserves `data/` across upgrades), or extract the portable zip to any writable folder and run `AI工作群.exe` (no Node.js required).
3. Follow the first-run wizard to scan local tools/models and pick the members you want in your workspace.

### Option 2: Run from Source

Requires Windows 10/11 and Node.js 18+.

```bash
git clone https://github.com/vamyane/ai-workgroup-hub.git
cd ai-workgroup-hub
npm install
npm start
```

Standalone local web server mode (prints a one-time URL with session token in the terminal):

```bash
npm run web
```

Build the Windows NSIS installer and portable archive (requires NSIS 3.x):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-win-installer.ps1
```

Build a portable Windows directory only:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-win-exe.ps1
```

## Project Structure

```text
├── electron/          # Electron main process, titlebar overlay, tray, sandboxed preload, IPC guards
├── server/            # HTTP/SSE server, ACP pool, session store, internal/external MCP, web bridges, guard
├── public/            # Frontend UI, Light/Dark themes, settings hub, and modal modules
├── assets/            # App icon
├── scripts/           # Windows NSIS installer and portable packaging scripts
└── docs/screenshots/  # Demo GIF and screenshots (recorded from synthetic demo data)
```

## FAQ

**Why does Windows SmartScreen warn when launching `AI工作群.exe`?**
This is an unsigned open-source build (no commercial EV code-signing certificate). Click **More info → Run anyway** to launch, verify the archive hash against `SHA256SUMS.txt`, or build directly from source.

**Is the workspace guard an OS sandbox?**
No. It performs heuristic checks during ACP `session/request_permission` prompts (and redirects `TEMP`/`TMP` to `.tmp`). Autonomous CLI tools that bypass permission prompts follow their own runtime policies. Avoid pointing agents at untrusted files or web content without external isolation.

**How do hidden web AI windows handle sign-in?**
If a hidden browser session is not signed in or hits a verification prompt, the window is automatically surfaced so you can sign in once, then resumes running in the background.

**Where is my data stored, and how do I uninstall?**
Everything (chat history, settings, DPAPI-encrypted keys) stays inside the portable `data/` directory (excluded via `.gitignore`). Close the app and delete the folder to uninstall cleanly.

## Compliance & Disclaimer

- Designed strictly for personal local use with your own authorized accounts and API keys.
- Not intended for account sharing, quota reselling, bulk automation, or scraping. When using web bridges, follow each provider's terms of service and normal usage rates.

## Contributing & License

Feedback, compatibility reports, English i18n PRs, and declarative `.hubmod.json` templates are welcome via [GitHub Issues](https://github.com/vamyane/ai-workgroup-hub/issues).

Source code is released under the [MIT License](./LICENSE). Third-party product names and locally extracted icons remain the property of their respective trademark holders; no proprietary third-party PNG icons are bundled in this repository.
