'use strict';

const { CODES, PrintError } = require('./engine');
const { choosePrinter } = require('./router');
const { layoutFor } = require('./stackOrder');
const fsp = require('node:fs/promises');
const { prepareFile } = require('./prepare');
const { pageCount } = require('./pdf');
const { sendRequest } = require('./sendRequest');
const { trackRuns } = require('./tracker');

/**
 * Prints the files of one job, one file at a time.
 *
 * For each file: download (cached) -> cover sheet (first file only) -> choose a printer ->
 * lay the file out for that printer (src/print/stackOrder.js: reverse order, single job,
 * sheet pairs) -> send the runs -> follow them in the OS queue until the printer has them.
 * Returns the printer used per file, so the shop sees where each file was printed.
 *
 * Stack order of a whole order:
 *  - face-down output (reverse order off): cover sheet, file 1, file 2, ... in order.
 *  - face-up output (reverse order on, decided by the printer the first file goes to): the
 *    whole order is one stack sent backwards: last file first, each file last page first, and
 *    the first file last with the cover sheet after it, so the cover ends on top.
 *
 * Failures:
 *  - printer problem (offline, out of paper, driver error): try another capable printer;
 *    if none is ready the file waits (up to `waitTimeoutMs`), then fails.
 *  - other errors: retried with a growing pause, up to `attempts` times.
 *  - bad file or cancelled on this computer: fails at once.
 *  - no enabled printer can ever do the file: fails at once with the reason.
 */
const DEFAULTS = { attempts: 4, backoffMs: 5000, waitTimeoutMs: 30 * 60_000, waitPollMs: 5000 };
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

class JobCancelled extends Error {
  constructor() {
    super('The job was taken off this computer');
    this.name = 'JobCancelled';
  }
}

function createRunner({ engine, registry, cache, renderSummary, workDir, onStatus = () => {}, sleep = realSleep, now = Date.now, ...opts }) {
  const cfg = { ...DEFAULTS, ...opts };
  const cancelled = new Set();
  const say = (ctx, state, reason, extra = {}) => onStatus({ jobId: ctx.jobId, fileIndex: ctx.index, fileName: ctx.fileName, state, reason, ...extra });

  const checkCancelled = (ctx) => {
    if (cancelled.has(ctx.jobId)) throw new JobCancelled();
  };

  async function fetchPdf(ctx, file) {
    const url = file.printUrl;
    if (!url) throw Object.assign(new PrintError('The file is still being prepared on the server', CODES.UNKNOWN), { notReady: true });
    try {
      return await cache.get(url);
    } catch (err) {
      throw new PrintError(`Could not download the file: ${err.message}`, err.retryable === false ? CODES.FILE_UNREADABLE : CODES.UNKNOWN);
    }
  }

  async function printOne(ctx, file) {
    say(ctx, 'preparing');
    const cachedPath = await fetchPdf(ctx, file);
    checkCancelled(ctx);

    let summary;
    if (ctx.coverSheet) {
      try {
        summary = await renderSummary(ctx.job, ctx.order);
      } catch {
        summary = undefined; // the order prints without a cover sheet rather than not at all
      }
    }
    // A file that can't be read fails at once, before waiting for a printer
    await fsp.readFile(cachedPath).then(pageCount).catch((err) => {
      throw new PrintError(`The PDF could not be read: ${err.message}`, CODES.FILE_UNREADABLE);
    });
    const scaling = (typeof cfg.getPrefs === 'function' ? cfg.getPrefs() : cfg.prefs || {}).pageScaling || 'fit';
    // Laid out per printer (page order depends on its tray); reused while the layout is the same
    let prepared = null;
    let preparedKey = null;
    const prepareFor = async (target) => {
      const layout = layoutFor(file, target);
      const key = JSON.stringify(layout);
      if (prepared && preparedKey === key) return prepared;
      if (prepared) await prepared.cleanup();
      prepared = null;
      prepared = await prepareFile({ file, cachedPath, workDir, name: `${ctx.jobId}-${ctx.index}`, summary, scaling, ...layout }).catch((err) => {
        throw new PrintError(`The PDF could not be read: ${err.message}`, CODES.FILE_UNREADABLE);
      });
      preparedKey = key;
      return prepared;
    };
    try {
      const waitStart = now();
      const excluded = [];
      let attempt = 0;
      for (;;) {
        checkCancelled(ctx);
        await registry.refresh().catch(() => undefined);
        const choice = choosePrinter(file, registry.snapshot().printers, { exclude: excluded });
        if (choice.impossible) throw Object.assign(new PrintError(choice.reason, CODES.NEEDS_ATTENTION), { fatal: true });
        if (choice.wait) {
          if (now() - waitStart > cfg.waitTimeoutMs) throw new PrintError(choice.reason, CODES.NEEDS_ATTENTION);
          say(ctx, 'attention', choice.reason);
          excluded.length = 0; // a printer that failed earlier may be back
          await sleep(cfg.waitPollMs);
          continue;
        }
        const target = choice.printer;
        const laidOut = await prepareFor(target);
        try {
          say(ctx, 'printing', undefined, { printer: target.name });
          const sent = await sendRequest(engine, {
            printer: target.name,
            sourcePath: laidOut.sourcePath,
            request: laidOut.request,
            scaling,
            title: `${ctx.job.orderId} ${ctx.job.deliveryNumber || ''}`.trim()
          });
          await trackRuns(engine, target.name, sent, {
            onUpdate: (u) => say(ctx, u.state === 'ok' ? 'printing' : u.state, u.reason, { printer: target.name }),
            sleep,
            now,
            describePending: () => registry.get(target.id)?.status?.message,
          });
          registry.notePrinted?.(target.name);
          return { printer: target.name, printerId: target.id };
        } catch (err) {
          if (err instanceof JobCancelled) throw err;
          if (!(err instanceof PrintError)) throw err;
          // Anything already queued for this attempt was cancelled by the tracker or sendRequest's caller
          if (err.sent?.length) await Promise.all(err.sent.map((s) => engine.cancel(target.name, s.jobRef).catch(() => undefined)));
          if (!err.retryable) throw err;
          if (err.printerIssue) {
            excluded.push(target.id);
            say(ctx, 'attention', `${target.displayName || target.name}: ${err.message}`);
            continue; // another printer, or wait for this one
          }
          if (++attempt >= cfg.attempts) throw err;
          say(ctx, 'retrying', err.message);
          await sleep(Math.min(cfg.backoffMs * 2 ** (attempt - 1), 60_000));
        }
      }
    } finally {
      if (prepared) await prepared.cleanup();
    }
  }

  /**
   * @param {object} job   server job
   * @param {object} opts  { order, done: number[], coverSheet, onFile(index, result) }
   * @returns {Promise<void>} resolves when every remaining file is printed
   */
  async function runJob(job, { order, done = [], coverSheet = false, onFile = () => {} } = {}) {
    cancelled.delete(job.jobId);
    const indices = job.files.map((_, i) => i).filter((i) => !done.includes(i));
    if (await stacksFaceUp(job, indices)) indices.reverse();
    for (const index of indices) {
      const file = job.files[index];
      const ctx = { job, order, jobId: job.jobId, index, fileName: file.name, coverSheet: coverSheet && index === firstUndone(job, done) };
      let result;
      try {
        result = await printOne(ctx, file);
      } catch (err) {
        if (err instanceof JobCancelled) return;
        say(ctx, 'failed', err.message);
        throw err;
      }
      say(ctx, 'done', undefined, { printer: result.printer });
      onFile(index, result);
    }
  }

  /**
   * Is the order sent as one backwards stack? Decided by the printer the first remaining file
   * would go to now (if none is ready: assuming every enabled printer is on). Files that end up on another printer
   * still get that printer's page order.
   */
  async function stacksFaceUp(job, indices) {
    if (indices.length < 2) return false;
    await registry.refresh().catch(() => undefined);
    const printers = registry.snapshot().printers;
    const lead = job.files[indices[0]];
    const choice = choosePrinter(lead, printers);
    const printer = choice.printer || choosePrinter(lead, printers.map((p) => ({ ...p, status: { ...p.status, online: true } }))).printer;
    return Boolean(printer && layoutFor(lead, printer).reverseOrder);
  }
  // The cover sheet goes on the first file of the order, once (not again when a job resumes)
  const firstUndone = (job, done) => (done.length ? -1 : 0);

  return { runJob, cancel: (jobId) => cancelled.add(jobId) };
}

module.exports = { createRunner, JobCancelled };
