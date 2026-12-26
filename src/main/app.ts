import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, powerSaveBlocker, shell, Tray } from 'electron';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { listNetworks, type Network } from '../engine/adapters.js';
import type { AppState } from '../shared/types.js';
import { Manager, type ManagerState, type SystemProxyControl } from './manager.js';
import { SystemProxy } from './system-proxy.js';
import { findUpdate, matchesHash } from './updater.js';

export interface AppOptions {
  listNetworks?: () => Promise<Network[]>;
  systemProxy?: SystemProxyControl;
  /** Replaced only for testing updates. */
  version?: string;
  runInstaller?: (file: string) => void;
  readClipboard?: () => string | Promise<string>;
}

export async function startApp(options: AppOptions = {}): Promise<void> {
  if (!app.requestSingleInstanceLock()) return app.quit();
  let win: BrowserWindow | undefined;
  let blocker: number | undefined;
  let quitting = false;
  let explainedTray = false;
  let updateStatus: string | undefined;
  const version = options.version ?? app.getVersion();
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
      updateTray();
      const running = state.downloads.find((d) => d.status === 'running');
      // Keep the PC awake while downloading.
      if (running && blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension');
      if (!running && blocker !== undefined) {
        powerSaveBlocker.stop(blocker);
        blocker = undefined;
      }
      if (!win || win.isDestroyed()) return;
      win.setProgressBar(running ? (running.size ? running.done / running.size : 2) : -1);
      win.webContents.send('state', withVersion(state));
    },
  });

  const withVersion = (state: ManagerState): AppState => ({ ...state, version, update: updateStatus });

  // ---- Tray ----

  const assets = path.join(import.meta.dirname, '../../assets');
  const tray = new Tray(path.join(assets, 'tray.png'));
  let shown = '';
  function updateTray(): void {
    const { combine } = manager.state();
    const now = `${combine.on} ${updateStatus}`;
    if (now === shown) return;
    shown = now;
    tray.setToolTip(`Speed Combine ${version}: ${combine.on ? 'on' : 'off'}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: combine.on ? 'Stop combining' : 'Combine', click: () => void toggle(!combine.on) },
        { label: 'Open', click: showWindow },
        { type: 'separator' },
        { label: `Version ${version}`, enabled: false },
        { label: updateStatus ?? 'Check for updates', enabled: !updateStatus, click: () => void checkForUpdates() },
        { type: 'separator' },
        { label: 'Quit', click: () => void quit() },
      ]),
    );
  }
  const toggle = async (on: boolean) => {
    const problem = await manager.setCombine(on);
    if (problem) dialog.showErrorBox('Could not combine', problem);
  };
  /** Resolves with false if the user chose to keep a download running. */
  const quit = async (beforeExit?: () => void): Promise<boolean> => {
    if (quitting) return false;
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
      if (choice === 0) return false;
    }
    quitting = true;
    await manager.close().catch(console.error);
    beforeExit?.();
    app.quit();
    return true;
  };

  // ---- Updates ----

  const updateFolder = path.join(app.getPath('temp'), 'speed-combine-update');
  const setUpdateStatus = (status: string | undefined) => {
    updateStatus = status;
    updateTray();
    if (win && !win.isDestroyed()) win.webContents.send('state', withVersion(manager.state()));
  };
  const ask = async (message: string, detail: string, buttons: string[]) => {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Speed Combine',
      message,
      detail,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    });
    return response === 0;
  };
  const checkForUpdates = async () => {
    if (updateStatus) return;
    setUpdateStatus('Checking for updates...');
    try {
      const update = await findUpdate(version);
      if (!update) {
        setUpdateStatus(undefined);
        await ask('You have the latest version', `Version ${version}`, ['OK']);
        return;
      }
      const yes = await ask(
        `Version ${update.version} is available`,
        `You have version ${version}. The app will close, update itself and open again.`,
        ['Update now', 'Later'],
      );
      if (!yes) return;
      setUpdateStatus('Downloading update...');
      await rm(updateFolder, { recursive: true, force: true });
      const file = await manager.fetchFile(update.url, updateFolder, (fraction) =>
        setUpdateStatus(`Downloading update: ${Math.floor(fraction * 100)}%`),
      );
      if (!(await matchesHash(file, update.sha256))) {
        await rm(updateFolder, { recursive: true, force: true });
        throw new Error('the downloaded file is damaged');
      }
      const runInstaller =
        options.runInstaller ??
        ((installer: string) => spawn(installer, ['--updated'], { detached: true, stdio: 'ignore' }).unref());
      await quit(() => runInstaller(file));
    } catch (error) {
      console.error('Update failed:', error);
      setUpdateStatus(undefined);
      await ask(
        'Could not update',
        `Check your internet connection and try again. You still have version ${version}.\n\nReason: ${(error as Error).message}`,
        ['OK'],
      );
    } finally {
      if (!quitting) setUpdateStatus(undefined);
    }
  };
  // The installer from the last update is no longer needed.
  void rm(updateFolder, { recursive: true, force: true }).catch(() => {});

  tray.on('click', showWindow);
  updateTray();

  const handle = (channel: string, run: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (_event, ...args) => run(...args));
  handle('getState', () => withVersion(manager.state()));
  handle('checkForUpdates', () => void checkForUpdates());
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
