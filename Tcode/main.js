const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const feed = require('./feed.js');

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
app.userAgentFallback = CHROME_UA;
// Silence harmless Windows cache-permission warnings
app.commandLine.appendSwitch('disk-cache-dir', path.join(require('os').tmpdir(), 'setup-scanner-cache'));
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

const DEFAULT_CFG = {
  interval: '1min',
  minConfidence: 55,
  minAgree: 4,
  minPayout: 80,
  maxLossStreak: 3,
  maxTradesDay: 12,
  leadSec: 60,
  autoScan: false
};

const dir = () => app.getPath('userData');
const readJson = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir(), name), 'utf8')); }
  catch { return fallback; }
};
const writeJson = (name, data) =>
  fs.writeFileSync(path.join(dir(), name), JSON.stringify(data, null, 2));

function createWindow() {
  const win = new BrowserWindow({
    width: 1500,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'Setup Scanner',
    backgroundColor: '#1a2530',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
}

ipcMain.handle('cfg:get', () => ({ ...DEFAULT_CFG, ...readJson('config.json', {}) }));
ipcMain.handle('cfg:set', (_e, cfg) => { writeJson('config.json', cfg); return true; });
ipcMain.handle('journal:get', () => readJson('journal.json', []));
ipcMain.handle('journal:set', (_e, j) => { writeJson('journal.json', j); return true; });

// ---------- chart feed capture ----------
// Listens (read only) to the WebSocket of the Quotex page, the same data its chart is drawn from.
const captureState = new Map(); // webContents id -> true while attached

function attachCapture(wc) {
  if (wc.isDestroyed()) return false;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    wc.debugger.sendCommand('Network.enable').catch(() => captureState.set(wc.id, false));
    captureState.set(wc.id, true);
    return true;
  } catch (err) {
    captureState.set(wc.id, false);
    return false;
  }
}

app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  wc.debugger.on('message', (_ev, method, p) => {
    if (method === 'Network.webSocketFrameReceived') feed.onFrame(p.requestId, p.response.opcode, p.response.payloadData, false);
    else if (method === 'Network.webSocketFrameSent') feed.onFrame(p.requestId, p.response.opcode, p.response.payloadData, true);
  });
  wc.debugger.on('detach', () => captureState.set(wc.id, false));
  attachCapture(wc);
  wc.on('did-start-loading', () => attachCapture(wc));
});

ipcMain.handle('feed:get', (_e, { asset, period, webviewId }) => {
  const wc = webContents.fromId(webviewId);
  if (wc && !captureState.get(wc.id)) attachCapture(wc);
  return { ...feed.getCandles(asset, period), payout: feed.getPayout(asset), attached: !!(wc && captureState.get(wc.id)) };
});
ipcMain.handle('feed:status', () => feed.status());
ipcMain.handle('feed:log', () => {
  const file = path.join(app.getPath('downloads'), 'quotex-feed-log.json');
  fs.writeFileSync(file, JSON.stringify(feed.status(), null, 2));
  return file;
});

// Trusted mouse click inside the Quotex webview (same mechanism automation tools use).
ipcMain.handle('qx:click', async (_e, { id, x, y }) => {
  const wc = webContents.fromId(id);
  if (!wc) return { ok: false, msg: 'Quotex view not found.' };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    if (!attachCapture(wc)) return { ok: false, msg: 'Click failed: close DevTools on the Quotex view and try again.' };
    const mouse = (type, extra = {}) =>
      wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
    await mouse('mouseMoved', { button: 'none' });
    await wait(80);
    await mouse('mousePressed', { clickCount: 1 });
    await wait(70);
    await mouse('mouseReleased', { clickCount: 1 });
    return { ok: true };
  } catch (err) {
    return { ok: false, msg: 'Click failed: ' + err.message };
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
