'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeTheme, nativeImage, safeStorage } = require('electron');

// Store user data in portable data/ folder or Electron userData
process.env.AI_HUB_DESKTOP_MODE = '1';
if (!process.env.AI_HUB_DATA_DIR) {
  const portableData = path.join(path.dirname(process.execPath), 'data');
  if (app.isPackaged) {
    process.env.AI_HUB_DATA_DIR = portableData;
  } else {
    process.env.AI_HUB_DATA_DIR = path.join(__dirname, '..', 'data');
  }
}

const { startHubServer } = require('../server/index');

const APP_ID = 'com.local.ai-workgroup-hub';
if (process.platform === 'win32') {
  app.setName('AI 工作群');
  app.setAppUserModelId(APP_ID);
}

const qaIdx = !app.isPackaged ? process.argv.indexOf('--qa-capture') : -1;
const qaOutDir = qaIdx !== -1 ? process.argv[qaIdx + 1] : null;

if (!qaOutDir) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

let mainWindow = null;
let tray = null;
let hubInstance = null;
let isQuitting = false;

function isWindows11() {
  if (process.platform !== 'win32') return false;
  const parts = os.release().split('.').map(Number);
  return parts[0] === 10 && (parts[2] || 0) >= 22000;
}

function getTitleBarOverlayColors(theme) {
  return theme === 'dark'
    ? { color: '#111318', symbolColor: '#F1F5F9', height: 42 }
    : { color: '#F2F4F8', symbolColor: '#111827', height: 42 };
}

function resolveAppIconPath() {
  const ico = path.join(__dirname, '..', 'assets', 'icon.ico');
  const png = path.join(__dirname, '..', 'assets', 'icon.png');
  if (process.platform === 'win32' && fs.existsSync(ico)) return ico;
  return fs.existsSync(png) ? png : undefined;
}

async function createMainWindow(serverUrl, initialTheme) {
  const win11 = isWindows11();
  const iconPath = resolveAppIconPath();

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 880,
    minHeight: 580,
    show: false,
    title: 'AI 工作群',
    icon: iconPath,
    backgroundColor: initialTheme === 'dark' ? '#111318' : '#F2F4F8',
    ...(win11 ? { backgroundMaterial: 'mica' } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: getTitleBarOverlayColors(initialTheme),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch (_e) {}
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!hubInstance || !hubInstance.url) {
      event.preventDefault();
      return;
    }
    try {
      const targetOrigin = new URL(url).origin;
      const hubOrigin = new URL(hubInstance.url).origin;
      if (targetOrigin !== hubOrigin) {
        event.preventDefault();
      }
    } catch (_e) {
      event.preventDefault();
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (!qaOutDir) {
      mainWindow.show();
    } else {
      // Show unobtrusively without stealing topmost focus for capturePage
      mainWindow.showInactive();
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && !qaOutDir && tray) {
      // Cleanly quit when clicking X so user isn't confused why process stayed open,
      // while tray still offers quick access while open.
      isQuitting = true;
    }
  });

  await mainWindow.loadURL(serverUrl);
}

function setupTray() {
  if (qaOutDir) return;
  const iconPath = resolveAppIconPath();
  if (!iconPath) return;
  try {
    const img = nativeImage.createFromPath(iconPath);
    tray = new Tray(img);
    tray.setToolTip('AI 工作群 · 本地多AI协同中枢');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => {
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出 AI 工作群',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch (_e) {}
}

function isTrustedSender(event) {
  if (!event || !hubInstance || !hubInstance.url) return false;
  const senderUrl = (event.senderFrame && event.senderFrame.url) || '';
  if (!senderUrl) return false;
  try {
    return new URL(senderUrl).origin === new URL(hubInstance.url).origin;
  } catch (_e) {
    return false;
  }
}

function registerIpc() {
  ipcMain.on('hub:get-ui-token', (event) => {
    event.returnValue = isTrustedSender(event) ? String(hubInstance.uiToken || '') : '';
  });

  ipcMain.handle('hub:set-theme', (event, theme) => {
    if (!isTrustedSender(event)) return false;
    const t = theme === 'dark' ? 'dark' : 'light';
    nativeTheme.themeSource = t;
    if (mainWindow) {
      try {
        mainWindow.setBackgroundColor(t === 'dark' ? '#111318' : '#F2F4F8');
      } catch (_e) {}
      if (process.platform === 'win32') {
        try {
          mainWindow.setTitleBarOverlay(getTitleBarOverlayColors(t));
        } catch (_e) {}
      }
    }
    return true;
  });

  ipcMain.handle('hub:pick-dir', async (event, defaultPath) => {
    if (!isTrustedSender(event) || !mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 AI 干活的本地项目文件夹',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('hub:pick-exe', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地 AI 命令行程序或脚本',
      properties: ['openFile'],
      filters: [
        { name: '可执行程序或脚本', extensions: ['exe', 'cmd', 'bat', 'ps1', 'js', 'mjs', 'cjs'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('hub:pick-icon', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 AI 头像图片',
      properties: ['openFile'],
      filters: [{ name: '图标与图片', extensions: ['png', 'ico', 'svg', 'jpg', 'jpeg', 'webp'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('hub:pick-app-icon', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地 AI 软件或快捷方式以读取其原版图标',
      properties: ['openFile'],
      filters: [
        { name: '程序 / 快捷方式 / 图标', extensions: ['exe', 'lnk', 'ico', 'png', 'svg', 'jpg', 'webp'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('hub:open-folder', async (event, dirPath) => {
    if (!isTrustedSender(event)) return false;
    if (dirPath && typeof dirPath === 'string' && fs.existsSync(dirPath)) {
      let realDir = '';
      try {
        realDir = fs.realpathSync(dirPath);
        if (!fs.statSync(realDir).isDirectory()) return false;
      } catch (_e) {
        return false;
      }
      await shell.openPath(realDir);
      return true;
    }
    return false;
  });

  ipcMain.handle('hub:reveal-file', async (event, filePath) => {
    if (!isTrustedSender(event)) return false;
    if (filePath && typeof filePath === 'string' && fs.existsSync(filePath)) {
      try {
        const real = fs.realpathSync(filePath);
        shell.showItemInFolder(real);
        return true;
      } catch (_e) {}
    }
    return false;
  });

  const SAFE_OPEN_EXTS = new Set([
    '.md', '.txt', '.json', '.csv', '.png', '.jpg', '.jpeg', '.webp', '.gif',
    '.mp4', '.webm', '.pdf', '.html', '.htm', '.docx', '.xlsx', '.pptx', '.zip',
  ]);
  ipcMain.handle('hub:open-file', async (event, filePath) => {
    if (!isTrustedSender(event)) return false;
    if (filePath && typeof filePath === 'string' && fs.existsSync(filePath)) {
      try {
        const real = fs.realpathSync(filePath);
        if (!fs.statSync(real).isFile()) return false;
        const ext = path.extname(real).toLowerCase();
        if (!SAFE_OPEN_EXTS.has(ext)) return false;
        await shell.openPath(real);
        return true;
      } catch (_e) {}
    }
    return false;
  });
}

async function runQaCaptureSequence(outDir) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wc = mainWindow.webContents;
  fs.mkdirSync(outDir, { recursive: true });

  const snap = async (filename) => {
    await sleep(360);
    const image = await wc.capturePage();
    fs.writeFileSync(path.join(outDir, filename), image.toPNG());
    console.log('CAPTURED:', filename);
  };

  await sleep(900);
  // Open Group chat -> Chat Menu -> 调整各 AI 模型 modal to verify Gemini Mode/Model/Thinking sync
  await wc.executeJavaScript(`(() => {
    const g = document.querySelector('#groupList .conv-item');
    if (g) g.click();
  })()`);
  await sleep(300);
  await wc.executeJavaScript(`document.getElementById('btnChatMenu').click();`);
  await sleep(200);
  await wc.executeJavaScript(`(() => {
    const item = document.querySelector('[data-act="groupModels"]');
    if (item) item.click();
  })()`);
  await sleep(2600);
  await snap('v24_01_group_models_modal.png');

  isQuitting = true;
  if (hubInstance) {
    hubInstance.dispose();
    hubInstance = null;
  }
  app.quit();
  setTimeout(() => process.exit(0), 500);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  global.__AI_HUB_SAFE_STORAGE__ = safeStorage;
  registerIpc();
  // Use dynamic available port (0) or 17880 so desktop app never fails on port conflicts
  hubInstance = await startHubServer(qaOutDir ? 0 : 17880);
  const initialTheme = (hubInstance.store && hubInstance.store.state.theme) || 'light';
  nativeTheme.themeSource = initialTheme;

  await createMainWindow(hubInstance.url, initialTheme);
  setupTray();

  if (qaOutDir) {
    await runQaCaptureSequence(qaOutDir);
  }
}).catch((err) => {
  console.error('[startup error]', err);
  try {
    dialog.showErrorBox('AI 工作群启动失败', (err && err.message) || String(err));
  } catch (_e) {}
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (hubInstance) {
    hubInstance.dispose();
    hubInstance = null;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
