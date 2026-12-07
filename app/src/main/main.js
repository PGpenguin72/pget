// PGet 主程序：視窗、系統匣、IPC、本機端點
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeTheme, nativeImage, Notification, session,
} = require('electron');

const { Settings, sanitize } = require('./settings');
const { I18n } = require('./i18n');
const { detectEngines } = require('./engines');
const { Manager } = require('./manager');
const { execFile } = require('node:child_process');
const { LocalServer } = require('./server');
const { Updater } = require('./updater');
const { Stats } = require('./stats');

const HOMEPAGE = 'https://pget.pg72.tw';
const REPO = 'https://github.com/PGpenguin72/pget';
const EXTENSIONS = {
  chrome: 'https://chromewebstore.google.com/detail/gffkakpdaiaeckkkbehghcpdnhlkpbdl',
  firefox: 'https://addons.mozilla.org/firefox/addon/pget/',
};
const ASSETS = path.join(__dirname, '..', 'assets');
const RENDERER = path.join(__dirname, '..', 'renderer');
const MAX_TORRENT_BYTES = 20 * 1024 * 1024;

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let settings;
let i18n;
let manager;
let server;
let win = null;
let tray = null;
let quitting = false;
let lastSpeed = 0;
let updater = null;
let stats = null;
const isMac = process.platform === 'darwin';
const t = (k, v) => i18n.t(k, v);

// ---------- 小工具 ----------

function formatSpeed(bps) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}/s`;
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  // 隱藏 Dock 時 PGet 不是「前景 App」，要主動搶焦點，不然視窗會開在其他 App 後面
  if (isMac) app.focus({ steal: true });
  win.focus();
}

// 關閉視窗時要不要留在系統匣／選單列（而不是結束）
function keepInTray() {
  if (!tray) return false;
  return settings.get('minimizeToTray') || (isMac && settings.get('hideDock'));
}

// macOS：只顯示在選單列（隱藏 Dock 圖示）。沒有選單列圖示時不隱藏，免得找不到 PGet。
function applyDock() {
  if (!isMac || !app.dock) return;
  const hide = settings.get('hideDock') && Boolean(tray);
  const visible = win && !win.isDestroyed() && win.isVisible();
  if (hide) {
    app.dock.hide();
    // 隱藏 Dock 會讓 App 失去前景，原本開著的視窗要再叫回來
    if (visible) setTimeout(showWindow, 50);
  } else {
    Promise.resolve(app.dock.show()).then(() => { if (visible) showWindow(); }).catch(() => {});
  }
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(ASSETS, 'icon.png'), silent: false });
  n.on('click', showWindow);
  n.show();
}

function applyTheme() {
  nativeTheme.themeSource = settings.get('theme');
}

function applyLoginItem() {
  if (process.platform === 'linux') return; // Linux 不支援，設定頁會說明
  try {
    app.setLoginItemSettings({ openAtLogin: settings.get('startAtLogin'), args: ['--hidden'] });
  } catch (err) {
    console.error('[login item]', err);
  }
}

// ---------- 視窗 ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1080,
    height: 700,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'PGet',
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181d' : '#f6f7f9',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  win.setMenu(null);
  win.loadFile(path.join(RENDERER, 'index.html'));
  win.once('ready-to-show', () => {
    if (!process.argv.includes('--hidden')) win.show();
  });

  // 不准在視窗裡開任何外部網頁
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // 隱藏 Dock 時沒有選單列，Cmd+Q／Cmd+W 自己處理
  win.webContents.on('before-input-event', (e, input) => {
    if (!isMac || input.type !== 'keyDown' || !input.meta || input.control || input.alt) return;
    const key = String(input.key).toLowerCase();
    if (key === 'q') { e.preventDefault(); quitting = true; app.quit(); }
    else if (key === 'w') { e.preventDefault(); win.close(); }
  });

  win.on('close', (e) => {
    if (!quitting && keepInTray()) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('minimize', () => {
    if (settings.get('minimizeToTray') && tray && process.platform !== 'darwin') win.hide();
  });
  win.on('closed', () => { win = null; });
}

// ---------- 系統匣 ----------

function trayImage() {
  const file = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const img = nativeImage.createFromPath(path.join(ASSETS, file));
  return img.isEmpty() ? nativeImage.createFromPath(path.join(ASSETS, 'icon.png')).resize({ width: 16, height: 16 }) : img;
}

let lastTrayLabel = '';
function buildTrayMenu(force = true) {
  if (!tray) return;
  const speedLabel = t('tray.speed', { speed: formatSpeed(lastSpeed) });
  // 選單開著時重建會被關掉，所以速度沒變就不重建
  if (!force && speedLabel === lastTrayLabel) return;
  lastTrayLabel = speedLabel;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: speedLabel, enabled: false },
    { type: 'separator' },
    { label: t('tray.show'), click: showWindow },
    { label: t('tray.pauseAll'), click: () => manager.pauseAll() },
    { label: t('tray.resumeAll'), click: () => manager.resumeAll() },
    ...(updater?.info?.stage === 'ready' ? [
      { type: 'separator' },
      { label: t('tray.restartToUpdate', { version: updater.info.latest }), click: installUpdate },
    ] : []),
    { type: 'separator' },
    { label: t('tray.quit'), click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(`PGet — ${speedLabel}`);
  if (process.platform === 'darwin') tray.setTitle(lastSpeed > 0 ? formatSpeed(lastSpeed) : '');
}

function createTray() {
  try {
    tray = new Tray(trayImage());
  } catch (err) {
    console.error('[tray]', err);
    tray = null;
    return;
  }
  tray.on('click', showWindow);
  buildTrayMenu();
}

// ---------- 擴充功能配對 ----------

async function confirmPair(client, signal) {
  showWindow();
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: t('pair.title'),
    message: t('pair.message'),
    detail: t('pair.detail', { client }),
    buttons: [t('pair.allow'), t('pair.deny')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal,
  });
  return response === 0 && !signal.aborted;
}

// ---------- 全部下載完成後 ----------

const AFTER_ALL = ['none', 'quit', 'sleep', 'shutdown'];
let afterAll = 'none';
let sawBusy = false;
let afterAllRunning = false;

function setAfterAll(v) {
  afterAll = AFTER_ALL.includes(v) ? v : 'none';
  sawBusy = false;
  send('afterAll:update', afterAll);
  return afterAll;
}

function powerCommand(action) {
  const p = process.platform;
  if (p === 'win32') {
    return action === 'shutdown' ? ['shutdown', ['/s', '/t', '0']] : ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']];
  }
  if (p === 'darwin') {
    return action === 'shutdown' ? ['osascript', ['-e', 'tell application "System Events" to shut down']] : ['pmset', ['sleepnow']];
  }
  return ['systemctl', [action === 'shutdown' ? 'poweroff' : 'suspend']];
}

// 有任務在跑 → 等到全部結束（沒有下載中、排隊、搬移中的）再執行
async function checkAfterAll(list) {
  if (afterAll === 'none' || afterAllRunning) return;
  const busy = list.some((x) => x.status === 'active' || x.status === 'queued' || x.moving || (x.dest === null && x.status === 'completed'));
  if (busy) { sawBusy = true; return; }
  if (!sawBusy) return;
  const action = afterAll;
  afterAllRunning = true;
  try {
    // 給使用者 60 秒反悔
    showWindow();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000);
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: t('afterAll.title'),
      message: t(`afterAll.confirm.${action}`),
      buttons: [t('afterAll.now'), t('common.cancel')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      signal: ac.signal,
    });
    clearTimeout(timer);
    setAfterAll('none');
    if (response === 1 && !ac.signal.aborted) return;
    if (action === 'quit') {
      quitting = true;
      app.quit();
      return;
    }
    manager.persist(true);
    settings.flush();
    const [cmd, args] = powerCommand(action);
    execFile(cmd, args, (err) => { if (err) notify(t('afterAll.failed'), err.message); });
  } finally {
    afterAllRunning = false;
  }
}

// ---------- 每次詢問存放位置 ----------

// 一次只跳一個選資料夾視窗，其餘排隊
const destQueue = [];
let askingDest = false;

// 記住每個類別上次選的資料夾
function rememberDir(category, dir) {
  settings.set({ recentDirs: { ...settings.get('recentDirs'), [category || 'other']: dir } });
}

function askDest(id) {
  if (!destQueue.includes(id)) destQueue.push(id);
  if (!askingDest) nextDest();
}

async function nextDest() {
  const id = destQueue.shift();
  if (!id) return;
  askingDest = true;
  try {
    const task = manager.tasks.get(id);
    if (task && task.dest === null) {
      showWindow();
      const fallback = manager.defaultDir(task.category);
      const r = await dialog.showOpenDialog(win, {
        title: t('dialog.pickDest', { name: task.name }),
        defaultPath: settings.get('recentDirs')[task.category || 'other'] || fallback,
        properties: ['openDirectory', 'createDirectory'],
      });
      // 取消 → 放到預設下載資料夾（有開自動分類就是類別子資料夾）
      const dir = r.canceled ? fallback : r.filePaths[0];
      if (!r.canceled) rememberDir(task.category, dir);
      manager.setDest(id, dir);
    }
  } catch (err) {
    console.error('[dest]', err);
  } finally {
    askingDest = false;
    nextDest();
  }
}

function addTask(req) {
  const id = manager.add(req);
  if (manager.tasks.get(id)?.dest === null) askDest(id);
  return id;
}

function addFromExtension(req) {
  // 同一個檔案（同檔名、同大小）沒下載完：換成新網址接著下載，不重新開始
  const old = manager.findResumable(req);
  if (old) {
    manager.updateUrl(old.id, req.url, req);
    notify(t('notify.urlUpdatedTitle'), old.name);
    return old.id;
  }
  const id = addTask(req);
  if (settings.get('focusOnAdd')) {
    showWindow();
  } else {
    notify(t('notify.addedTitle'), req.filename || req.url);
  }
  return id;
}

// ---------- 從命令列／第二個實例收到的 magnet 或 .torrent ----------

function handleArgv(argv) {
  for (const a of argv.slice(1)) {
    if (/^magnet:/i.test(a)) {
      try { addTask({ url: a, kind: 'magnet' }); } catch (e) { console.error(e); }
    } else if (/\.torrent$/i.test(a) && fs.existsSync(a)) {
      try { addTorrentFile({ torrentPath: a }); } catch (e) { console.error(e); }
    }
  }
}

function addTorrentFile(req) {
  const p = req.torrentPath;
  if (typeof p !== 'string' || !/\.torrent$/i.test(p) || !path.isAbsolute(p)) throw new Error(t('error.badTorrent'));
  const st = fs.statSync(p);
  if (!st.isFile() || st.size > MAX_TORRENT_BYTES) throw new Error(t('error.badTorrent'));
  const torrent = fs.readFileSync(p).toString('base64');
  return addTask({ ...req, torrent, torrentName: path.basename(p).replace(/\.torrent$/i, ''), url: '' });
}

// ---------- IPC ----------

function initPayload() {
  return {
    version: app.getVersion(),
    platform: process.platform,
    homepage: HOMEPAGE,
    extensions: EXTENSIONS,
    afterAll,
    locale: i18n.locale,
    dict: i18n.dict,
    settings: settings.publicView(),
    engines: manager.engineStatus(),
    tasks: manager.list(),
    serverPort: server?.port || 0,
    update: updater?.info || null,
  };
}

function registerIpc() {
  const h = (ch, fn) => ipcMain.handle(ch, (_e, ...args) => fn(...args));

  h('app:init', () => initPayload());

  h('tasks:add', (reqs) => {
    const ids = [];
    const errors = [];
    for (const r of Array.isArray(reqs) ? reqs.slice(0, 500) : []) {
      try {
        if (!r || typeof r !== 'object') continue;
        const clean = {
          url: typeof r.url === 'string' ? r.url.trim() : '',
          filename: r.filename, dir: r.dir, connections: r.connections, speedLimit: r.speedLimit,
          quality: typeof r.quality === 'string' ? r.quality : undefined,
          kind: typeof r.kind === 'string' ? r.kind : 'auto',
          referrer: r.referrer, userAgent: r.userAgent, cookies: r.cookies,
          checksum: typeof r.checksum === 'string' ? r.checksum : '',
          subs: typeof r.subs === 'boolean' ? r.subs : undefined,
          autoDir: r.autoDir === true,
        };
        ids.push(r.torrentPath ? addTorrentFile({ ...clean, torrentPath: r.torrentPath }) : addTask(clean));
      } catch (err) {
        errors.push({ url: r?.url || r?.torrentPath || '', error: err.message });
      }
    }
    return { ids, errors };
  });
  h('tasks:pause', (id) => manager.pause(id));
  h('tasks:resume', (id) => manager.resume(id));
  h('tasks:retry', (id) => manager.retry(id));
  h('tasks:remove', (id, del) => manager.remove(id, Boolean(del)));
  h('tasks:pauseAll', () => manager.pauseAll());
  h('tasks:resumeAll', () => manager.resumeAll());
  h('tasks:clearCompleted', () => manager.clearCompleted());
  h('tasks:openFile', async (id) => {
    const f = manager.mainFile(id);
    if (!f || !fs.existsSync(f)) return { ok: false, error: t('error.fileMissing') };
    const err = await shell.openPath(f);
    return { ok: !err, error: err };
  });
  h('tasks:openFolder', (id) => {
    const f = manager.mainFile(id);
    const task = manager.tasks.get(id);
    if (f && fs.existsSync(f)) shell.showItemInFolder(f);
    else if (task && fs.existsSync(task.dir)) shell.openPath(task.dir);
    else return { ok: false, error: t('error.fileMissing') };
    return { ok: true };
  });
  h('video:probe', (req) => manager.probeVideo({
    url: String(req?.url || ''), cookies: '', userAgent: '', referrer: '',
  }));

  h('tasks:updateUrl', (id, url) => manager.updateUrl(id, String(url || '').trim()));
  h('tasks:reorder', (id, beforeId) => manager.reorder(id, beforeId));
  h('tasks:startNow', (id) => manager.startNow(id));
  h('app:setAfterAll', (v) => setAfterAll(v));
  h('tasks:moveTo', async (id) => {
    const task = manager.tasks.get(id);
    if (!task || !('dest' in task)) return;
    const r = await dialog.showOpenDialog(win, {
      title: t('dialog.pickDest', { name: task.name }),
      defaultPath: task.dest || settings.get('recentDirs')[task.category || 'other'] || manager.defaultDir(task.category),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled) return;
    rememberDir(task.category, r.filePaths[0]);
    manager.setDest(id, r.filePaths[0]);
  });
  h('dialog:pickFolder', async (current) => {
    const r = await dialog.showOpenDialog(win, {
      title: t('dialog.pickFolder'),
      defaultPath: typeof current === 'string' ? current : settings.get('downloadDir'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  h('dialog:pickTorrent', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: t('dialog.pickTorrent'),
      filters: [{ name: 'BitTorrent', extensions: ['torrent'] }],
      properties: ['openFile', 'multiSelections'],
    });
    return r.canceled ? [] : r.filePaths;
  });

  h('settings:set', (patch) => {
    const p = sanitize(patch);
    delete p.pairedClients; // 配對清單只能由主程序修改
    settings.set(p);
    return settings.publicView();
  });
  h('settings:revoke', (id) => {
    settings.set({ pairedClients: settings.get('pairedClients').filter((c) => c.id !== id) });
    return settings.publicView();
  });
  h('update:check', () => updater.check(true));
  h('update:install', () => installUpdate());
  h('stats:get', () => stats.summary());
  h('stats:clear', () => { stats.clear(); return stats.summary(); });
  h('shell:openExternal', (url) => {
    // 只開本專案自己的網址與擴充功能商店頁
    if (typeof url === 'string' && (url.startsWith(`${HOMEPAGE}/`) || url === HOMEPAGE || url.startsWith(`${REPO}`) || Object.values(EXTENSIONS).includes(url))) {
      shell.openExternal(url);
    }
  });
}

function onSettingsChanged(changed) {
  if ('theme' in changed) applyTheme();
  if ('startAtLogin' in changed) applyLoginItem();
  if ('hideDock' in changed) applyDock();
  if ('language' in changed) {
    i18n.setLanguage(settings.get('language'));
    buildTrayMenu();
    send('i18n:update', { locale: i18n.locale, dict: i18n.dict });
  }
  manager.applySettings(changed);
  send('settings:update', settings.publicView());
}

// 結束前收好 aria2、本機端點、設定與統計（一般結束與更新安裝共用）
let cleanedUp = false;
async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  quitting = true;
  try {
    updater?.stop();
    server?.stop();
    await manager?.stop();
    settings?.flush();
    stats?.flush();
  } catch (err) {
    console.error('[cleanup]', err);
  }
}

async function installUpdate() {
  if (updater?.info?.stage !== 'ready') return false;
  await cleanup();
  tray?.destroy();
  tray = null;
  try {
    if (updater.installNow()) return true;
  } catch (err) {
    console.error('[updater] install failed', err);
  }
  app.quit(); // 已經收拾好了，安裝失敗就照一般方式結束（下次啟動會再檢查）
  return false;
}

function setupUpdater() {
  updater = new Updater({ isEnabled: () => settings.get('checkUpdates') });
  let lastStage = null;
  updater.on('state', (info) => {
    send('update:available', info);
    // 選單開著時重建會被關掉，只在狀態改變（例如下載好了）時重建
    if (info.stage !== lastStage) {
      lastStage = info.stage;
      buildTrayMenu();
    }
  });
  updater.on('downloaded', (info) => {
    notify(t('update.readyTitle'), t('update.readyBody', { version: info.latest }));
  });
  updater.on('available', (info) => {
    notify(t('update.availableTitle'), t('update.available', { version: info.latest }));
  });
  updater.start();
}

// ---------- 啟動 ----------

app.on('second-instance', (_e, argv) => {
  showWindow();
  if (manager) handleArgv(argv);
});

app.whenReady().then(async () => {
  // 開發版用不同的 App ID，免得 Windows 把正式版的工作列／通知圖示對應到 electron.exe
  if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'tw.pg72.pget' : 'tw.pg72.pget.dev');

  settings = new Settings();
  i18n = new I18n(settings.get('language'));
  applyTheme();
  settings.onChange(onSettingsChanged);

  // 介面不需要任何權限（通知由主程序發）
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const engines = detectEngines();
  manager = new Manager({ settings, engines, t });
  manager.on('tasks', (list, speed) => {
    lastSpeed = speed;
    send('tasks:update', list, speed);
    checkAfterAll(list);
  });
  manager.on('engines', (st) => send('engines:update', st));
  stats = new Stats();
  stats.on('change', () => send('stats:update'));
  manager.on('completed', (task) => {
    stats.record(task);
    if (settings.get('notifyOnComplete')) notify(t('notify.doneTitle'), task.name);
  });
  manager.on('failed', (task) => {
    if (settings.get('notifyOnComplete')) notify(t('notify.failedTitle'), task.name);
  });

  setupUpdater(); // 要在 registerIpc 之前，介面一開就可能按「立即檢查」
  registerIpc();
  createWindow();
  createTray();
  applyDock();
  setInterval(() => buildTrayMenu(false), 2000);

  await manager.start();
  send('engines:update', manager.engineStatus());
  for (const task of manager.awaitingDest()) askDest(task.id);
  handleArgv(process.argv);

  server = new LocalServer({
    version: app.getVersion(),
    settings,
    confirmPair,
    onAdd: addFromExtension,
  });
  try {
    await server.start();
  } catch (err) {
    console.error('[server]', err);
  }

});

app.on('activate', showWindow);

app.on('window-all-closed', () => {
  // 有系統匣就繼續在背景跑
  if (!keepInTray()) {
    quitting = true;
    app.quit();
  }
});

app.on('before-quit', async (e) => {
  quitting = true;
  if (cleanedUp) return;
  e.preventDefault();
  try {
    await cleanup();
  } finally {
    tray?.destroy();
    tray = null;
    app.quit();
  }
});
