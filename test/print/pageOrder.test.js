'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');
const { BLANK, pageOrder, reversePageIndices } = require('../../src/print/pdf');
const { buildRequest } = require('../../src/print/request');
const { prepareFile } = require('../../src/print/prepare');
const { printSettings, reportedReverse, usesSheetPairs, layoutFor, printerKind } = require('../../src/print/stackOrder');
const { createRunner } = require('../../src/print/runner');
const { createCache } = require('../../src/print/cache');
const { createFileEngine } = require('../../src/print/engines/fileEngine');
const { renderSummary } = require('../../src/print/summary');

const B = 'blank';
/** 1-based page numbers, 'blank' for padding, so expectations read like the printed sheets. */
const human = (order) => order.map((i) => (i === BLANK ? B : i + 1));

/** A PDF whose page k is (100 + tag + k) points wide, with text, so tests can tell pages apart. */
async function taggedPdf(pages, tag = 0) {
  const d = await PDFDocument.create();
  for (let i = 1; i <= pages; i++) d.addPage([100 + tag + i, 400]).drawText(`p${i}`, { x: 10, y: 10, size: 8 });
  return Buffer.from(await d.save());
}
/** What a printed PDF holds, page by page: 'f<tag>p<k>', 'blank', or 'summary'. */
async function contents(bytes, tags = [0]) {
  const d = await PDFDocument.load(bytes);
  return d.getPages().map((p) => {
    const w = Math.round(p.getWidth());
    if (!p.node.Contents()) return B;
    if (w === 595) return 'summary';
    const tag = [...tags].sort((a, b) => b - a).find((t) => w > 100 + t);
    return `f${tag}p${w - 100 - tag}`;
  });
}

// ── Page order ───────────────────────────────────────────────────────

test('reverse order, single-sided, totals 1..6: last page first', () => {
  const want = { 1: [1], 2: [2, 1], 3: [3, 2, 1], 4: [4, 3, 2, 1], 5: [5, 4, 3, 2, 1], 6: [6, 5, 4, 3, 2, 1] };
  for (let n = 1; n <= 6; n++) assert.deepEqual(human(reversePageIndices(n, false)), want[n], `total ${n}`);
});

test('reverse order, sheet pairs, totals 1..6: sheets last first, odd last sheet padded with a blank', () => {
  const want = {
    1: [1, B],
    2: [1, 2],
    3: [3, B, 1, 2],
    4: [3, 4, 1, 2],
    5: [5, B, 3, 4, 1, 2],
    6: [5, 6, 3, 4, 1, 2],
  };
  for (let n = 1; n <= 6; n++) assert.deepEqual(human(reversePageIndices(n, true)), want[n], `total ${n}`);
  // The bug this replaces: reversePageIndices(5, true) was [4,2,3,0,1], pairing page 5 with page 3
  assert.deepEqual(reversePageIndices(5, true), [4, BLANK, 2, 3, 0, 1]);
});

test('normal order: single-sided as is; sheet pairs padded so each copy starts on a new sheet', () => {
  for (let n = 1; n <= 6; n++) {
    assert.deepEqual(human(pageOrder(n)), Array.from({ length: n }, (_, i) => i + 1));
    assert.deepEqual(human(pageOrder(n, { pairs: true })), [...Array.from({ length: n }, (_, i) => i + 1), ...(n % 2 ? [B] : [])]);
  }
});

// ── Colour pages follow their pages ─────────────────────────────────

test('colorPages are remapped after reversal (single-sided)', () => {
  const order = pageOrder(5, { reverse: true });
  const r = buildRequest({ color: 'mixed', colorPages: [1, 4], sided: 'single', copies: 1, pages: 5 }, { order, pairs: false });
  // Printed positions: 1=p5 2=p4 3=p3 4=p2 5=p1 -> colour at positions 2 and 5
  assert.deepEqual(r.runs.map((x) => `${x.colour}:${x.pages.join(',')}`), ['bw:1', 'color:2', 'bw:3,4', 'color:5']);
  assert.equal(r.totalPages, 5);
});

test('colorPages are remapped after reversal (sheet pairs, odd count with blank)', () => {
  const order = pageOrder(5, { reverse: true, pairs: true }); // 5,blank,3,4,1,2
  const r = buildRequest({ color: 'mixed', colorPages: [3], sided: 'double', copies: 2, pages: 5 }, { order, pairs: true });
  assert.deepEqual(
    r.runs.map((x) => `${x.colour}:${x.pages.join(',')}x${x.copies}`),
    ['bw:1,2x1', 'color:3,4x1', 'bw:5,6x1', 'bw:1,2x1', 'color:3,4x1', 'bw:5,6x1']
  );
  assert.equal(r.totalPages, 6);
});

test('prepareFile reverse + colour: the colour run holds the customer\'s colour page', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-order-'));
  const cached = path.join(dir, 'c.pdf');
  await fs.writeFile(cached, await taggedPdf(4));
  const file = { pageSize: 'A4', sided: 'single', color: 'mixed', colorPages: [2], copies: 1, pages: 4 };
  const out = await prepareFile({ file, cachedPath: cached, workDir: dir, name: 'J-0', reverseOrder: true, pairs: false });
  const pages = await contents(await fs.readFile(out.sourcePath));
  assert.deepEqual(pages, ['f0p4', 'f0p3', 'f0p2', 'f0p1']);
  const colourRun = out.request.runs.find((r) => r.colour === 'color');
  assert.deepEqual(colourRun.pages.map((pos) => pages[pos - 1]), ['f0p2']);
});

// ── Copies padding ──────────────────────────────────────────────────

test('copies of an odd double-sided file each start on a new sheet (blank added to the PDF)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-order-'));
  const cached = path.join(dir, 'c.pdf');
  await fs.writeFile(cached, await taggedPdf(3));
  const file = { pageSize: 'A4', sided: 'double', color: 'bw', copies: 2, pages: 3 };
  for (const reverseOrder of [false, true]) {
    const out = await prepareFile({ file, cachedPath: cached, workDir: dir, name: `J-${reverseOrder}`, reverseOrder, pairs: true });
    const pages = await contents(await fs.readFile(out.sourcePath));
    assert.deepEqual(pages, reverseOrder ? ['f0p3', B, 'f0p1', 'f0p2'] : ['f0p1', 'f0p2', 'f0p3', B]);
    // One run with copies=2 over an even page count: copy 2 can't start on copy 1's last back
    assert.deepEqual(out.request.runs, [{ pages: [1, 2, 3, 4], colour: 'bw', copies: 2 }]);
    assert.equal(out.request.totalPages, 4);
    await out.cleanup();
  }
});

test('a double-sided file on a printer that cannot duplex is not laid out in sheet pairs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-order-'));
  const cached = path.join(dir, 'c.pdf');
  await fs.writeFile(cached, await taggedPdf(3));
  const file = { pageSize: 'A4', sided: 'double', color: 'bw', copies: 1, pages: 3 };
  const epson = { name: 'EPSON_L3250', driver: 'EPSON L3250 Series', caps: { color: true, duplex: false, media: ['A4'] }, reverseOrder: true };
  const layout = layoutFor(file, epson);
  assert.deepEqual(layout, { reverseOrder: true, cohesive: false, pairs: false });
  const out = await prepareFile({ file, cachedPath: cached, workDir: dir, name: 'J', ...layout });
  assert.deepEqual(await contents(await fs.readFile(out.sourcePath)), ['f0p3', 'f0p2', 'f0p1']);
});

// ── Per-printer defaults ────────────────────────────────────────────

test('reverse order default comes from page-delivery / output-bin when the printer reports it', () => {
  assert.equal(reportedReverse({ pageDeliveryDefault: 'same-order-face-up' }), true);
  assert.equal(reportedReverse({ pageDeliveryDefault: 'reverse-order-face-up' }), false);
  assert.equal(reportedReverse({ pageDeliveryDefault: 'same-order-face-down' }), false);
  assert.equal(reportedReverse({ pageDeliveryDefault: 'reverse-order-face-down' }), true);
  assert.equal(reportedReverse({ outputBinDefault: 'face-up' }), true);
  assert.equal(reportedReverse({ outputBinDefault: 'face-down' }), false);
  assert.equal(reportedReverse({ outputBinDefault: 'auto', outputBinSupported: ['face-down', 'auto'] }), false);
  assert.equal(reportedReverse({ outputBinSupported: ['face-up'] }), true);
  assert.equal(reportedReverse({ outputBinSupported: ['face-up', 'face-down'] }), undefined);
  assert.equal(reportedReverse({ pageDeliveryDefault: 'system-specified' }), undefined);
  assert.equal(reportedReverse(null), undefined);
  // The printer's report wins over its type
  const laserFaceUp = printSettings({ driver: 'HP LaserJet Pro M404', caps: { outputBinDefault: 'face-up' } });
  assert.deepEqual([laserFaceUp.reverseOrder, laserFaceUp.reverseOrderSource], [true, 'printer']);
});

test('without a report: inkjets reverse, lasers do not, unknown printers reverse', () => {
  const s = (p) => printSettings(p);
  assert.deepEqual([s({ driver: 'EPSON L3250 Series' }).reverseOrder, s({ driver: 'EPSON L3250 Series' }).reverseOrderSource], [true, 'type']);
  assert.deepEqual([s({ driver: 'HP Color LaserJet Pro M454dw' }).reverseOrder, s({ driver: 'HP Color LaserJet Pro M454dw' }).reverseOrderSource], [false, 'type']);
  assert.equal(s({ driver: 'Brother HL-L2350DW series' }).reverseOrder, false);
  assert.deepEqual([s({ name: 'Office' }).reverseOrder, s({ name: 'Office' }).reverseOrderSource], [true, 'default']);
  assert.equal(printerKind({ driver: 'Canon PIXMA G3010' }), 'inkjet');
  assert.equal(printerKind({ driver: 'HP Smart Tank 580' }), 'inkjet');
  assert.equal(printerKind({ driver: 'Canon imageCLASS MF264dw' }), 'laser');
});

test('single-job mode is off by default, on only for inkjets, and the shop can override both', () => {
  assert.equal(printSettings({ name: 'Office' }).singleJob, false);
  assert.equal(printSettings({ driver: 'HP Color LaserJet Pro M454dw', caps: { color: true } }).singleJob, false);
  assert.equal(printSettings({}).singleJob, false);
  assert.deepEqual([printSettings({ driver: 'EPSON L3250 Series' }).singleJob, printSettings({ driver: 'EPSON L3250 Series' }).singleJobSource], [true, 'type']);
  const chosen = printSettings({ driver: 'EPSON L3250 Series' }, { reverseOrder: false, singleJob: false });
  assert.deepEqual([chosen.reverseOrder, chosen.reverseOrderSource, chosen.singleJob, chosen.singleJobSource], [false, 'shop', false, 'shop']);
});

test('sheet pairs only for a double-sided file on a printer that reports two-sided printing', () => {
  assert.equal(usesSheetPairs({ sided: 'double' }, { caps: { duplex: true } }), true);
  assert.equal(usesSheetPairs({ sided: 'double' }, { caps: { duplex: false } }), false);
  assert.equal(usesSheetPairs({ sided: 'double' }, { caps: null }), false);
  assert.equal(usesSheetPairs({ sided: 'single' }, { caps: { duplex: true } }), false);
});

// ── Whole-order stack ───────────────────────────────────────────────

async function orderSetup(printer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-stack-'));
  const bodies = { '/f0.pdf': await taggedPdf(2, 0), '/f1.pdf': await taggedPdf(3, 20), '/f2.pdf': await taggedPdf(1, 40) };
  const srv = http.createServer((req, res) => res.end(bodies[req.url]));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const engine = createFileEngine({ dir: path.join(dir, 'out'), printers: [{ name: printer.name, displayName: printer.name }] });
  const list = [{ id: 'p', displayName: printer.name, enabled: true, isDefault: true, status: { online: true }, ...printer }];
  const registry = { refresh: async () => {}, snapshot: () => ({ printers: list }), get: (id) => list.find((p) => p.id === id) };
  const runner = createRunner({ engine, registry, cache: createCache({ dir: path.join(dir, 'cache'), backoffMs: 1 }), renderSummary, workDir: path.join(dir, 'work'), sleep: async () => {} });
  const files = [0, 1, 2].map((i) => ({ name: `f${i}.pdf`, printUrl: `${base}/f${i}.pdf`, pageSize: 'A4', color: 'bw', sided: 'single', copies: 1, pages: 1 }));
  const job = { jobId: 'J1', orderId: 'FP1', deliveryNumber: 'D-1', deliveryType: 'pickup', createdAt: '2026-11-18T10:00:00.000Z', files };
  const printedStack = async () => {
    const out = [];
    for (const j of engine.jobs.values()) out.push(...(await contents(await fs.readFile(j.file), [0, 20, 40])));
    return out;
  };
  return { runner, job, printedStack, engine, close: () => srv.close() };
}

test('face-up printer: the whole order is sent backwards, summary last so it ends on top', async () => {
  const t = await orderSetup({ name: 'EPSON_L3250', driver: 'EPSON L3250 Series', caps: { color: true, duplex: false, media: ['A4'] }, reverseOrder: true, singleJob: true });
  const order = [];
  await t.runner.runJob(t.job, { coverSheet: true, onFile: (i) => order.push(i) });
  assert.deepEqual(order, [2, 1, 0]);
  const sent = await t.printedStack();
  assert.deepEqual(sent, ['f40p1', 'f20p3', 'f20p2', 'f20p1', 'f0p2', 'f0p1', 'summary']);
  // Face-up: each sheet lands on top, so reading the stack from the top is the reverse of sending
  assert.deepEqual([...sent].reverse(), ['summary', 'f0p1', 'f0p2', 'f20p1', 'f20p2', 'f20p3', 'f40p1']);
  t.close();
});

test('face-down printer: summary first, then the files in order', async () => {
  const t = await orderSetup({ name: 'HP_Laser', driver: 'HP LaserJet Pro M404', caps: { color: false, duplex: true, media: ['A4'] }, reverseOrder: false, singleJob: false });
  const order = [];
  await t.runner.runJob(t.job, { coverSheet: true, onFile: (i) => order.push(i) });
  assert.deepEqual(order, [0, 1, 2]);
  assert.deepEqual(await t.printedStack(), ['summary', 'f0p1', 'f0p2', 'f20p1', 'f20p2', 'f20p3', 'f40p1']);
  t.close();
});

test('registry: per-printer reverse order / single job show the default until the shop chooses', async () => {
  const { createRegistry } = require('../../src/print/registry');
  let saved = {};
  const engine = {
    listPrinters: async () => [
      { id: 'epson', name: 'EPSON_L3250', driver: 'EPSON L3250 Series', status: { online: true } },
      { id: 'laser', name: 'HP_Laser', driver: 'HP Color LaserJet Pro M454dw', status: { online: true } },
    ],
    capabilities: async (name) => (name === 'HP_Laser' ? { color: true, duplex: true, media: ['A4'], outputBinDefault: 'face-down' } : { color: true, duplex: false, media: ['A4'] }),
  };
  const registry = createRegistry({ engine, store: { get: () => saved, set: (v) => (saved = v) } });
  await registry.refresh();
  const pick = (id) => {
    const p = registry.snapshot().printers.find((x) => x.id === id);
    return [p.reverseOrder, p.reverseOrderSource, p.singleJob, p.singleJobSource];
  };
  assert.deepEqual(pick('epson'), [true, 'type', true, 'type']);
  assert.deepEqual(pick('laser'), [false, 'printer', false, 'default']);
  registry.update('epson', { reverseOrder: false, singleJob: false });
  assert.deepEqual(pick('epson'), [false, 'shop', false, 'shop']);
  registry.update('epson', { reverseOrder: null, singleJob: null });
  assert.deepEqual(pick('epson'), [true, 'type', true, 'type']);
  assert.equal('reverseOrder' in saved.epson, false);
});
