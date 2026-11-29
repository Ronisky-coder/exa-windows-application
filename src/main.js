'use strict';
// Exa for Windows. Stays in the tray. Right-click a folder or file, choose "Ask Exa":
//   file   -> sent straight to Exa
//   folder -> a small window lists what is inside with tick boxes; only the ticked files are sent
// Exa opens in this app's own window, which keeps you signed in.
const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, shell, dialog, screen, net, powerMonitor } = require('electron');
const core = require('./core');

const API = process.env.EXA_API || core.DEFAULT_API;
const SITE = process.env.EXA_SITE || core.DEFAULT_SITE;
const SITE_ORIGIN = new URL(SITE).origin;
const state = { exa: null, picker: null, mini: null, root: null, tray: null, quitting: false, sending: false, theme: null };

function icon() { return nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png')); }

// Keeps a note of what the Exa window does (page address without the query, errors) and shows a plain page if Exa cannot load.
function where(u) { try { const x = new URL(u); return x.origin + x.pathname; } catch (_) { return '?'; } }
function watch(w, isExa) {
  const c = w.webContents; let errs = 0;
  c.setUserAgent(c.getUserAgent() + ' ExaDesktop/' + app.getVersion());        // the website uses this to know it is inside the app (small answer window)
  c.on('did-finish-load', () => {
    note('page loaded ' + where(c.getURL()));
    if (isExa && c.executeJavaScript) {                                          // so the tick-box window can match the theme you use in Exa
      c.executeJavaScript("(function(){var c=(getComputedStyle(document.body).backgroundColor.match(/\\d+/g)||[38,38,36]);return (+c[0]*299+ +c[1]*587+ +c[2]*114)/1000>140?'light':'dark'})()")
        .then((t) => { if (t === 'light' || t === 'dark') state.theme = t; }).catch(() => {});
    }
  });
  c.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return;                                  // -3 = replaced by a newer load, not a failure
    note('page failed ' + code + ' ' + desc + ' ' + where(url));
    w.loadFile(path.join(__dirname, '..', 'picker', 'offline.html'));
    keepTrying(w, url);
  });
  c.on('render-process-gone', (_e, d) => note('page process gone: ' + (d && d.reason)));
  c.on('unresponsive', () => note('page not responding'));
  c.on('console-message', (_e, level, msg, line, src) => { if (level >= 3 && errs++ < 20) note('page error: ' + String(msg).slice(0, 300) + ' (' + where(src) + ':' + line + ')'); });
  c.on('before-input-event', (e, i) => {                                 // Ctrl+R / F5 reload, Ctrl+Shift+I opens the developer tools
    if (i.type !== 'keyDown') return;
    if (i.key === 'F5' || (i.control && i.key.toLowerCase() === 'r')) { e.preventDefault(); c.reloadIgnoringCache(); }
    else if (i.control && i.shift && i.key.toLowerCase() === 'i') { e.preventDefault(); c.toggleDevTools(); }
  });
}

// When the page cannot load (no internet, or Exa is not answering) the window shows a calm "reconnecting" page, and
// Exa keeps knocking in the background: quickly at first, then calmer, and straight away when the computer wakes up or
// the network comes back. The moment Exa answers, the real page loads by itself. Nothing for the person to press.
const KNOCK_STEPS = [2000, 3000, 5000, 8000, 13000, 20000, 30000];
function knock(url) {
  return new Promise((resolve) => {
    let done = false; const end = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const target = new URL(url).origin + '/version.json';
      const req = net.request({ method: 'GET', url: target, cache: 'no-store' });
      const t = setTimeout(() => { try { req.abort(); } catch (_) {} end(false); }, 8000);
      req.on('response', (res) => { clearTimeout(t); end(res.statusCode > 0 && res.statusCode < 500); });
      req.on('error', () => { clearTimeout(t); end(false); });
      req.end();
    } catch (_) { end(false); }
  });
}
function keepTrying(w, url) {
  if (w.__exaKeep) return;
  let n = 0, timer = null;
  const target = /^https:\/\/exa\.openwist\.com\//.test(url || '') ? url : 'https://exa.openwist.com/new';
  const stop = () => { clearTimeout(timer); w.__exaKeep = false; powerMonitor.removeListener('resume', now); };
  const now = () => { clearTimeout(timer); n = 0; attempt(); };
  const attempt = async () => {
    if (w.isDestroyed()) return stop();
    if (await knock(target)) { note('back online, reloading ' + where(target)); stop(); if (!w.isDestroyed()) w.loadURL(target); return; }
    timer = setTimeout(attempt, KNOCK_STEPS[Math.min(n++, KNOCK_STEPS.length - 1)]);
  };
  w.__exaKeep = true;
  w.once('closed', stop);
  powerMonitor.on('resume', now);
  timer = setTimeout(attempt, KNOCK_STEPS[0]);
}

function exaWindow(quiet) {
  if (state.exa && !state.exa.isDestroyed()) return state.exa;
  const w = new BrowserWindow({
    width: 1100, height: 780, minWidth: 380, minHeight: 520, show: false, title: 'Exa Assistant', icon: icon(), autoHideMenuBar: true,
    backgroundColor: '#262624', webPreferences: { preload: path.join(__dirname, 'update-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  w.setMenuBarVisibility(false);
  w.on('page-title-updated', (e) => e.preventDefault());          // the title bar and taskbar always say Exa Assistant
  w.once('ready-to-show', () => { if (!quiet) w.show(); });
  w.on('close', (e) => { if (!state.quitting) { e.preventDefault(); w.hide(); } });       // closing hides it; Quit is in the tray
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (!/^https:/i.test(url) && !url.startsWith(SITE_ORIGIN)) e.preventDefault(); });
  watch(w, true);
  w.loadURL(SITE + '/new').catch(() => {});       // a load that is replaced by a newer one (or fails) is reported by watch()
  state.exa = w;
  return w;
}

function showExa(url) {
  const w = exaWindow();
  if (url) w.loadURL(url).catch(() => {});
  if (w.isMinimized()) w.restore();
  w.show(); w.focus();
  return w;
}

function toggleExa() {
  const w = state.exa;
  if (w && !w.isDestroyed() && w.isVisible() && w.isFocused()) w.hide(); else showExa();
}

// Where small windows appear: the picker next to the pointer (where you just clicked), the answer window in the bottom right corner.
function nearPointer(wd, ht) {
  const p = screen.getCursorScreenPoint(), a = screen.getDisplayNearestPoint(p).workArea;
  return { x: Math.round(Math.min(Math.max(p.x - 40, a.x + 8), a.x + a.width - wd - 8)), y: Math.round(Math.min(Math.max(p.y - 40, a.y + 8), a.y + a.height - ht - 8)) };
}
function bottomRight(wd, ht) {
  const a = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  return { x: a.x + a.width - wd - 16, y: a.y + a.height - ht - 16 };
}
// Clicking anywhere else dismisses a small window, unless it is busy: the answer window keeps going while Exa is working
// (the page puts "working" in its title) and stays until you close it.
function dismissOnBlur(w, busy) {
  w.on('blur', () => setTimeout(() => { if (!w.isDestroyed() && !w.isFocused() && !busy()) w.destroy(); }, 200));
}

function closeMini() { if (state.mini && !state.mini.isDestroyed()) state.mini.destroy(); state.mini = null; }

// The small answer window: Exa's own page in a lean layout (the website switches to it for "&mini=1" inside this app).
// It sends the ticked files by itself and shows the thinking and the answer. "Open in app" continues the same chat in the Exa window.
function openMini(url) {
  closeMini();
  const wd = 440, ht = 640, pos = bottomRight(wd, ht);
  const w = new BrowserWindow({
    width: wd, height: ht, x: pos.x, y: pos.y, show: false, frame: false, transparent: true, resizable: false, maximizable: false, hasShadow: false, alwaysOnTop: true, title: 'Exa', icon: icon(),
    backgroundColor: '#00000000', webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  watch(w, false);
  w.once('ready-to-show', () => { w.show(); w.focus(); });
  w.webContents.setWindowOpenHandler(({ url: u }) => {
    if (u.startsWith(SITE_ORIGIN + '/new?open=')) { showExa(u); closeMini(); } else if (/^https?:/i.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, u) => { if (!/^https:/i.test(u) && !u.startsWith(SITE_ORIGIN)) e.preventDefault(); });
  dismissOnBlur(w, () => /working/.test(w.webContents.getTitle()));
  w.on('closed', () => { if (state.mini === w) state.mini = null; });
  w.loadURL(url).catch(() => {});
  state.mini = w;
  return w;
}

function problem(msg) { dialog.showMessageBox({ type: 'info', title: 'Ask Exa', message: msg, buttons: ['OK'] }); }

async function sendAndOpen(paths, root, origin, name) {
  const bundle = core.buildBundle(paths, root, origin, name);
  const id = await core.postHandoff(API, bundle);
  openMini(core.handoffUrl(SITE, id) + '&mini=1');
}

function openPicker(folder) {
  if (state.picker && !state.picker.isDestroyed()) state.picker.destroy();
  state.root = folder;
  const wd = 420, ht = 520, pos = nearPointer(wd, ht);
  const w = new BrowserWindow({
    width: wd, height: ht, x: pos.x, y: pos.y, title: 'Ask Exa', icon: icon(), autoHideMenuBar: true,
    show: false, frame: false, transparent: true, resizable: false, maximizable: false, hasShadow: false, alwaysOnTop: true, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  w.setMenuBarVisibility(false);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.on('closed', () => { if (state.picker === w) { state.picker = null; state.root = null; } });
  w.once('ready-to-show', () => { w.show(); w.focus(); });
  dismissOnBlur(w, () => state.sending);
  w.loadFile(path.join(__dirname, '..', 'picker', 'picker.html'));
  state.picker = w;
}

// A short note kept on this computer only (what Windows handed to the app), so a failure can be diagnosed: %APPDATA%\Exa\last-run.log
function note(text) {
  try { const fs = require('fs'); const f = path.join(app.getPath('userData'), 'last-run.log'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, new Date().toISOString() + '  ' + text + '\n'); } catch (_) {}
}

function ask(target) {
  const fs = require('fs');
  if (/^[A-Za-z]:$/.test(target)) target += '\\';                      // "D:" means the current folder of D; "D:\\" is the drive
  let st; try { st = fs.statSync(target); } catch (err) {
    note('could not open ' + JSON.stringify(target) + ' (' + (err && err.code) + '); app arguments: ' + JSON.stringify(process.argv.slice(1)));
    return problem('Ask Exa could not find that item:\n' + target);
  }
  if (st.isDirectory()) return openPicker(target);
  if (!st.isFile()) return problem('Ask Exa can only take files and folders.');
  const dir = path.dirname(target);
  sendAndOpen([target], dir, 'file', path.basename(target)).catch((e) => problem(e.message));
}

function handle(argv) {
  note('started with ' + JSON.stringify(argv.slice(1)));
  const a = core.parseArgs(argv);
  if (a.ask) ask(a.ask); else if (!a.hidden) showExa();
}

// The picker may only ask about the folder that was right-clicked, and only from its own window.
function fromPicker(e) { return !!state.picker && !state.picker.isDestroyed() && e.sender === state.picker.webContents && !!state.root; }
// In-app update: the Exa page (only from Exa's own address) asks for the new installer; it is downloaded to the temp folder, checked to be a
// Windows program of a sensible size, then run quietly. The installer closes this app, replaces it and opens it again.
function fromExaPage(e) {
  try { return !!state.exa && !state.exa.isDestroyed() && e.sender === state.exa.webContents && new URL(e.senderFrame ? e.senderFrame.url : e.sender.getURL()).origin === SITE_ORIGIN; } catch (_) { return false; }
}
function tellUpdate(state_, pct, msg) { try { if (state.exa && !state.exa.isDestroyed()) state.exa.webContents.send('update:state', { state: state_, pct, msg: msg || '' }); } catch (_) {} }
async function installUpdate(url) {
  const u = new URL(String(url));
  if (u.protocol !== 'https:' || !(u.hostname === 'openwist.com' || u.hostname.endsWith('.openwist.com'))) throw new Error('That update address is not allowed.');
  const fs = require('fs'), os = require('os'), cp = require('child_process');
  const file = path.join(os.tmpdir(), 'Exa-Setup-update.exe');
  try { fs.rmSync(file, { force: true }); } catch (_) {}
  tellUpdate('downloading', 0);
  const res = await net.fetch(u.toString(), { redirect: 'follow' });
  if (!res.ok) throw new Error('The download did not start (error ' + res.status + ').');
  const total = Number(res.headers.get('content-length')) || 0; let got = 0, last = -1;
  const out = fs.createWriteStream(file); const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    out.write(Buffer.from(value)); got += value.length;
    const pct = total ? Math.floor(got * 100 / total) : 0; if (pct !== last) { last = pct; tellUpdate('downloading', pct); }
  }
  await new Promise((r) => out.end(r));
  const head = Buffer.alloc(2); const fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd);
  if (got < 5000000 || head.toString('latin1') !== 'MZ') { try { fs.rmSync(file, { force: true }); } catch (_) {} throw new Error('The downloaded file is incomplete. Try again.'); }
  tellUpdate('installing', 100);
  const child = cp.spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }); child.unref();
  state.quitting = true; setTimeout(() => app.quit(), 600);
}
function registerIpc() {
  ipcMain.handle('update:install', async (e, url) => {
    if (!fromExaPage(e)) throw new Error('Not allowed.');
    try { await installUpdate(url); return { ok: true }; } catch (err) { tellUpdate('error', 0, String(err && err.message || 'The update could not be installed.')); return { ok: false }; }
  });
  ipcMain.handle('picker:init', (e) => { if (!fromPicker(e)) throw new Error('Not allowed.'); return Object.assign(core.listDir(state.root, state.root), { theme: state.theme }); });
  ipcMain.handle('picker:list', (e, dir) => { if (!fromPicker(e)) throw new Error('Not allowed.'); return Object.assign(core.listDir(state.root, String(dir)), { theme: state.theme }); });
  ipcMain.handle('picker:send', async (e, paths) => {
    if (!fromPicker(e)) throw new Error('Not allowed.');
    state.sending = true;
    try {
      await sendAndOpen(paths, state.root, 'folder', path.basename(state.root));
      if (state.picker && !state.picker.isDestroyed()) state.picker.close();
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
    finally { state.sending = false; }
  });
  ipcMain.handle('picker:cancel', (e) => { if (fromPicker(e)) state.picker.close(); });
}

function makeTray() {
  const t = new Tray(icon().resize({ width: 16, height: 16 }));
  t.setToolTip('Exa Assistant');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Open Exa', click: () => showExa() },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }); } },
    { type: 'separator' },
    { label: 'Quit Exa', click: () => { state.quitting = true; app.quit(); } },
  ]);
  t.setContextMenu(menu());
  t.on('click', () => showExa());
  state.tray = t;
}

// Nothing unexpected inside the app may ever show a technical box: it is written to the log (%APPDATA%\\Exa\\last-run.log) and the app carries on.
process.on('uncaughtException', (e) => { try { note('uncaught: ' + ((e && e.stack) || e)); } catch (_) {} });
process.on('unhandledRejection', (e) => { try { note('unhandled: ' + ((e && e.stack) || e)); } catch (_) {} });

function start() {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.setAppUserModelId('com.openwist.exa');
  app.on('second-instance', (_e, argv) => handle(argv));
  app.on('window-all-closed', () => {});                       // keeps running in the tray
  app.on('before-quit', () => { state.quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.whenReady().then(() => {
    registerIpc();
    makeTray();
    try { globalShortcut.register('Alt+Space', toggleExa); } catch (_) {}   // if another program owns it, the tray still works
    handle(process.argv);
    // Load Exa quietly in the background (the window stays hidden). The small windows and the main window then open from saved files instead of starting cold.
    setTimeout(() => { try { exaWindow(true); } catch (_) {} }, 1500);
  });
}

module.exports = { start, state };
if (process.versions.electron) start();
