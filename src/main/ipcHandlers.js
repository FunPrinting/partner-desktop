/**
 * IPC between the windows and the main process.
 *
 * Tokens stay in the main process: the windows call the web API through
 * 'api:request', which only allows the partner API paths.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ipcMain, shell } = require('electron');
const session = require('./session');
const jobSync = require('./jobSync');
const { openOrderWindow } = require('./orderWindow');
const { checkForUpdates } = require('./updater');
const { reportError } = require('./errorReporter');
const prefs = require('./prefs');
const { createPartnerApi } = require('./partnerApi');
const partnerApi = createPartnerApi({ apiFetch: session.apiFetch, apiFetchBuffer: session.apiFetchBuffer });

const API_PATH = /^\/api\/(?:partner|chat)\/[A-Za-z0-9/_.?=&%-]*$/;
const API_METHODS = new Set(['GET', 'POST', 'PATCH']);

/** Only our own pages (loaded from disk) may use the IPC API. */
function fromApp(event) {
  const url = event.senderFrame?.url || '';
  return url.startsWith('file://');
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!fromApp(event)) throw new Error('Not allowed');
    return fn(...args);
  });
}

function on(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (!fromApp(event)) return;
    fn(...args);
  });
}

/** Writes a poster PDF to a private temp folder; returns its path. */
async function savePoster(buffer, { code, shopId, size }) {
  const dir = path.join(os.tmpdir(), 'funprinting-posters');
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const label = String(code || shopId || 'shop').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'shop';
  const file = path.join(dir, `FunPrinting-QR-${label}-${String(size).toUpperCase() === 'A5' ? 'A5' : 'A4'}.pdf`);
  await fs.promises.writeFile(file, buffer, { mode: 0o600 });
  return file;
}

function registerIpcHandlers(getMainWindow, { onSignedIn, printService }) {
  // ── Session ──────────────────────────────────────────────────────────

  handle('session:get', () => session.publicState());

  handle('session:sign-in', async () => {
    try {
      const state = await session.signIn();
      onSignedIn();
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      return { ok: true, state };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  handle('session:sign-out', async () => {
    await jobSync.releaseCurrent();
    await session.signOut();
    return { ok: true };
  });

  // ── Web API proxy ────────────────────────────────────────────────────

  handle('api:request', async (req) => {
    const method = String(req?.method || 'GET').toUpperCase();
    const path = String(req?.path || '');
    if (!API_METHODS.has(method) || !API_PATH.test(path) || path.includes('..')) {
      return { ok: false, status: 400, data: { error: 'Request not allowed' } };
    }
    try {
      return await session.apiFetch(path, { method, body: req.body });
    } catch (err) {
      if (err instanceof session.NotSignedInError) return { ok: false, status: 401, data: { error: 'Not signed in' } };
      return { ok: false, status: 0, data: { error: 'Network error. Check your internet connection.' } };
    }
  });

  // ── Jobs ─────────────────────────────────────────────────────────────

  handle('jobs:get', () => jobSync.snapshot());
  handle('jobs:sync', () => jobSync.sync('manual').then(() => jobSync.snapshot()));
  handle('jobs:action', async ({ jobId, action, reason } = {}) => {
    if (typeof jobId !== 'string' || !jobId) return { ok: false, error: 'Missing job' };
    try {
      return await jobSync.jobAction(jobId, action, reason);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('jobs:set-paused', (paused) => {
    jobSync.setPaused(Boolean(paused));
    return jobSync.snapshot();
  });

  // ── Print again on this computer only (not logged, no job status change) ──
  // The order window asks the server to reprint (jobs:action 'reprint'); this is the
  // fallback it offers when the server can't be reached.
  handle('queue:print-again', (order) => {
    const printUrls = Array.isArray(order?.printURLs) ? order.printURLs : [];
    const fileUrls = Array.isArray(order?.fileURLs) && order.fileURLs.length ? order.fileURLs : order?.fileURL ? [order.fileURL] : [];
    const opts = order?.printingOptions || {};
    const files = [];
    fileUrls.forEach((url, i) => {
      const printUrl = printUrls[i] || (/\.pdf(\?|$)/i.test(String(url)) ? url : '');
      if (typeof printUrl !== 'string' || !/^https:\/\//i.test(printUrl)) return;
      const fo = opts.fileOptions?.[i] || {};
      files.push({
        url,
        printUrl,
        name: String(order.originalFileNames?.[i] || order.originalFileName || `File ${i + 1}`).slice(0, 200),
        pageSize: fo.pageSize || opts.pageSize || 'A4',
        color: fo.color || opts.color || 'bw',
        sided: fo.sided || opts.sided || 'single',
        copies: fo.copies || opts.copies || 1,
        colorPages: Array.isArray(fo.colorPages) ? fo.colorPages : [],
      });
    });
    if (!files.length) return { ok: false, error: 'This order has no files ready to print' };
    const job = { jobId: `local-${Date.now()}`, orderId: String(order.orderId || ''), files };
    printService.runner.runJob(job, {}).catch((err) => reportError(err, { context: { kind: 'print-again' } }));
    return { ok: true, files: files.length };
  });
  // ── Shops ────────────────────────────────────────────────────────────
  handle('shops:list', () => partnerApi.listShops());
  handle('device:set-shop', (shopId) => partnerApi.setDeviceShop(shopId === null ? null : String(shopId)));
  // The QR poster is downloaded with the signed-in session (the token never leaves the
  // main process), saved to a temp file and opened in the system PDF viewer.
  handle('shops:open-poster', async ({ shopId, size, code } = {}) => {
    const res = await partnerApi.downloadPoster(String(shopId || ''), String(size || 'a4'));
    if (!res.ok) return { ok: false, network: res.network, error: res.error };
    try {
      const file = await savePoster(res.buffer, { code, shopId, size });
      const err = await shell.openPath(file);
      return err ? { ok: false, error: `Saved to ${file}, but it could not be opened: ${err}`, file } : { ok: true, file };
    } catch (err) {
      return { ok: false, error: `Could not save the poster: ${err.message}` };
    }
  });
  // ── Address search (Shop page map) ───────────────────────────────────
  // Through the signed-in session to our server (cached there), never straight to Nominatim
  handle('geo:geocode', (q) => partnerApi.geocode(typeof q === 'string' ? q : ''));
  handle('geo:reverse-geocode', ({ lat, lng } = {}) => partnerApi.reverseGeocode(lat, lng));

  // ── Printers ─────────────────────────────────────────────────────────
  handle('printers:list', () => printService.registry.snapshot());
  handle('printers:refresh', async () => {
    await printService.registry.refresh();
    return printService.registry.snapshot();
  });
  handle('printers:test', async (id) => {
    try {
      const { ms } = await printService.printTestPage(String(id));
      return { ok: true, seconds: Math.round(ms / 100) / 10 };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('printers:scan', async () => {
    await printService.scanNetwork();
    return printService.registry.snapshot();
  });
  handle('printers:add', async (foundId) => {
    try {
      const r = await printService.addNetworkPrinter(String(foundId));
      jobSync.sync('printers changed').catch(() => undefined);
      return { ok: true, ...r, snapshot: printService.registry.snapshot() };
    } catch (err) {
      return { ok: false, code: err.code, error: err.message };
    }
  });
  handle('printers:remove', async (id) => {
    const current = jobSync.snapshot().current;
    if (current && current.files.some((f) => !f.done && f.printer && f.printer === printService.registry.get(String(id))?.name)) {
      return { ok: false, error: 'This printer is printing an order. Remove it after the order finishes.' };
    }
    try {
      const r = await printService.removePrinter(String(id));
      jobSync.sync('printers changed').catch(() => undefined);
      return { ok: true, ...r, snapshot: printService.registry.snapshot() };
    } catch (err) {
      return { ok: false, code: err.code, error: err.message };
    }
  });
  handle('printers:move', async (id) => {
    try {
      await printService.movePrinter(String(id));
      return { ok: true, snapshot: printService.registry.snapshot() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('printers:update', (id, patch) => {
    if (typeof id !== 'string') throw new Error('Unknown printer');
    const p = patch && typeof patch === 'object' ? patch : {};
    const pick = (v) => (typeof v === 'boolean' || v === null ? v : undefined);
    const snap = printService.registry.update(id, { enabled: p.enabled, preferredBw: p.preferredBw, reverseOrder: pick(p.reverseOrder), singleJob: pick(p.singleJob) });
    jobSync.sync('printers changed').catch(() => undefined);
    return snap;
  });
  // ── Preferences ──────────────────────────────────────────────────────

  handle('prefs:get', () => prefs.get());
  handle('prefs:set', (patch) => prefs.set(patch && typeof patch === 'object' ? patch : {}));

  // ── Windows, updates, errors ────────────────────────────────────────

  on('open-order-window', (order) => {
    if (order && typeof order.orderId === 'string') openOrderWindow(order);
  });

  on('check-updates', () => checkForUpdates(getMainWindow));
  handle('app:version', () => require('electron').app.getVersion());
  on('open-dashboard', () => require('electron').shell.openExternal(`${require('./config').getActiveWebUrl()}/partner/dashboard`));

  on('report-error', (report) => {
    if (!report || typeof report.message !== 'string') return;
    const err = new Error(report.message.slice(0, 5000));
    err.name = typeof report.name === 'string' ? report.name.slice(0, 200) : 'RendererError';
    if (typeof report.stack === 'string') err.stack = report.stack.slice(0, 20000);
    reportError(err, { context: { kind: 'renderer', url: String(report.url || '').slice(0, 300) } });
  });

  handle('clear-data', async () => {
    await jobSync.releaseCurrent();
    await session.signOut();
    return { ok: true };
  });
}

module.exports = { registerIpcHandlers };
