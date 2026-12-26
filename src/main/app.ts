import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, powerSaveBlocker, shell, Tray } from 'electron';
import path from 'node:path';
import { listNetworks, type Network } from '../engine/adapters.js';
import type { AppState } from '../shared/types.js';
import { Manager, type SystemProxyControl } from './manager.js';
import { SystemProxy } from './system-proxy.js';

export interface AppOptions {
  listNetworks?: () => Promise<Network[]>;
  systemProxy?: SystemProxyControl;
  readClipboard?: () => string | Promise<string>;
}

export async function startApp(options: AppOptions = {}): Promise<void> {
  if (!app.requestSingleInstanceLock()) return app.quit();
  let win: BrowserWindow | undefined;
  let blocker: number | undefined;
  let quitting = false;
  let explainedTray = false;
  const showWindow = () => {
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  };
  app.on('second-instance', () => {
    showWindow();
  });

  await app.whenReady();
  app.setAppUserModelId('com.speedcombine.app');
  Menu.setApplicationMenu(null);

  const manager = new Manager({
    settingsFile: path.join(app.getPath('userData'), 'settings.json'),
    defaultFolder: app.getPath('downloads'),
    listNetworks: options.listNetworks ?? listNetworks,
    systemProxy:
      options.systemProxy ?? new SystemProxy(path.join(app.getPath('userData'), 'connection-backup.json')),
    onChange: (state) => {
      updateTray(state);
      const running = state.downloads.find((d) => d.status === 'running');
      // Keep the PC awake while downloading.
      if (running && blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension');
      if (!running && blocker !== undefined) {
        powerSaveBlocker.stop(blocker);
        blocker = undefined;
      }
      if (!win || win.isDestroyed()) return;
      win.setProgressBar(running ? (running.size ? running.done / running.size : 2) : -1);
      win.webContents.send('state', state);
    },
  });

  // ---- Tray ----

  const assets = path.join(import.meta.dirname, '../../assets');
  const tray = new Tray(path.join(assets, 'tray.png'));
  let shown: boolean | undefined;
  function updateTray({ combine }: AppState): void {
    if (combine.on === shown) return;
    shown = combine.on;
    tray.setToolTip(combine.on ? 'Speed Combine: on' : 'Speed Combine: off');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: combine.on ? 'Stop combining' : 'Combine', click: () => void toggle(!combine.on) },
        { label: 'Open', click: showWindow },
        { type: 'separator' },
        { label: 'Quit', click: () => void quit() },
      ]),
    );
  }
  const toggle = async (on: boolean) => {
    const problem = await manager.setCombine(on);
    if (problem) dialog.showErrorBox('Could not combine', problem);
  };
  const quit = async () => {
    if (quitting) return;
    if (manager.busy) {
      showWindow();
      const choice = dialog.showMessageBoxSync(win!, {
        type: 'warning',
        message: 'A download is still running',
        detail: 'If you quit now, it will be cancelled and you will have to start it again.',
        buttons: ['Keep downloading', 'Cancel download and quit'],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice === 0) return;
    }
    quitting = true;
    await manager.close().catch(console.error);
    app.quit();
  };
  tray.on('click', showWindow);
  updateTray(manager.state());

  const handle = (channel: string, run: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (_event, ...args) => run(...args));
  handle('getState', () => manager.state());
  handle('setCombine', (on) => manager.setCombine(on === true));
  handle('add', (url) => manager.add(String(url)));
  handle('cancel', (id) => manager.cancel(Number(id)));
  handle('retry', (id) => manager.retry(Number(id)));
  handle('remove', (id) => manager.remove(Number(id)));
  handle('setNetwork', (name, change) => manager.setNetwork(String(name), Object(change)));
  handle('showInFolder', (id) => {
    const file = manager.pathOf(Number(id));
    if (file) shell.showItemInFolder(file);
  });
  handle('chooseFolder', async () => {
    if (!win) return;
    const result = await dialog.showOpenDialog(win, {
      title: 'Where should downloads be saved?',
      defaultPath: manager.folder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.filePaths[0]) manager.setFolder(result.filePaths[0]);
  });
  handle('clipboardLink', async () => {
    const text = (await (options.readClipboard ?? (() => clipboard.readText()))()).trim();
    return /^https?:\/\/\S+$/i.test(text) && text.length < 4096 ? text : undefined;
  });

  win = new BrowserWindow({
    width: 900,
    height: 760,
    minWidth: 520,
    minHeight: 480,
    show: false,
    title: 'Speed Combine',
    icon: path.join(assets, 'icon.png'),
    backgroundColor: '#0b0b0b',
    webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs') },
  });
  win.once('ready-to-show', () => win?.show());
  // The window only ever shows our own page.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  // Closing the window keeps the app in the tray.
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    win?.hide();
    if (!explainedTray) {
      explainedTray = true;
      new Notification({ title: 'Speed Combine is still running', body: 'Find it next to the clock. Right-click it to quit.' }).show();
    }
  });
  // Covers Windows shutting down, which does not wait for anything slow.
  win.on('session-end', () => manager.restoreConnection());
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });
  app.on('window-all-closed', () => app.quit());

  void manager.start();
  await win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
}
