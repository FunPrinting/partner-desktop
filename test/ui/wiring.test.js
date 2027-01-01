'use strict';
/**
 * Source checks for renderer wiring that has no DOM-free seam: Print again goes to the
 * server, COD cash is settled by the shop through the partner COD endpoint.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('Print again asks the server to reprint; printing locally is only the network-failure fallback', () => {
  const src = read('src/ui/orderWindow.js');
  const handler = src.slice(src.indexOf("$('print-again-btn').addEventListener"));
  const server = handler.indexOf("jobAction(order.job.jobId, 'reprint'");
  const fallbackCheck = handler.indexOf('isNetworkFailure(result)');
  const local = handler.indexOf('printAgain(order)');
  assert.ok(server > 0, 'reprint goes through jobAction');
  assert.ok(fallbackCheck > server && local > fallbackCheck, 'local print only after a network failure');
});

test('the windows load the job tools before the scripts that use them', () => {
  for (const html of ['index.html', 'order-window.html']) {
    const s = read(html);
    const tools = s.indexOf('src="src/ui/jobTools.js"');
    assert.ok(tools > 0, `${html} loads jobTools.js`);
    assert.ok(tools < s.indexOf('src="src/ui/util.js"'), `${html} loads jobTools.js before util.js`);
  }
});

test('COD cash is confirmed by the shop with the partner COD endpoint (mark_collected)', () => {
  const util = read('src/ui/util.js');
  assert.match(util, /codActionFor\(order, 'mark_collected'\)/);
  assert.match(util, /\/api\/partner\/orders\/\$\{encodeURIComponent\(order\.orderId\)\}\/cod/);
  assert.doesNotMatch(read('preload.js'), /cashCollected/);
});

test('no text says the customer QR scan settles or auto-completes payment', () => {
  for (const f of ['index.html', 'order-window.html', 'src/ui/util.js', 'src/ui/orders.js', 'src/ui/orderWindow.js', 'src/ui/shop.js', 'src/ui/jobs.js']) {
    const s = read(f);
    assert.doesNotMatch(s, /auto[- ]complete/i, f); // (not the HTML autocomplete attribute)
    assert.doesNotMatch(s, /QR verification on pickup/i, f);
  }
});
test('printer errors (e.g. PRINTER_NETWORK_MISSING) are shown from status.message for set-up and found printers', () => {
  const src = read('src/ui/settings.js');
  assert.match(src, /offline \? p\.status\.message/);
  assert.match(src, /!f\.reachable\s*\?\s*\(f\.status && f\.status\.message\)/);
});
