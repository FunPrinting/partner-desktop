'use strict';
/**
 * jobSync's sync loop and fallback poll, with Electron, the session and the printers
 * replaced by fakes: single-flight syncs, the 20 s poll, backoff on network errors,
 * no poll while paused or signed out.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-jobsync-'));
class NotSignedInError extends Error {}
const fake = {
  deviceId: 'dev_1',
  // set per test: answers GET /api/partner/v1/jobs?scope=active
  jobs: async () => ({ ok: true, status: 200, data: { jobs: [] } }),
  calls: [],
};
const session = {
  NotSignedInError,
  getDeviceId: () => fake.deviceId,
  apiFetch: async (p, opts) => {
    fake.calls.push(p);
    if (p === '/api/partner/v1/jobs?scope=active') return fake.jobs();
    return { ok: true, status: 200, data: {} };
  },
  apiFetchBuffer: async () => ({ ok: false, status: 404, data: {} }),
};
const stubs = {
  electron: { app: { getPath: () => userData }, Notification: { isSupported: () => false } },
  './session': session,
  './errorReporter': { reportError() {} },
  './prefs': { get: () => ({}) },
};
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (Object.hasOwn(stubs, request) && (request === 'electron' || parent?.filename?.endsWith(path.join('src', 'main', 'jobSync.js')))) return stubs[request];
  return realLoad.call(this, request, parent, isMain);
};
const jobSync = require('../../src/main/jobSync');
Module._load = realLoad;

// No printers: the sync lists jobs but never claims one
jobSync.init(() => {}, {
  printService: { registry: { events: new EventEmitter(), usable: () => [], snapshot: () => ({ printers: [] }) }, runner: { cancel() {} } },
});

const listCalls = () => fake.calls.filter((p) => p.startsWith('/api/partner/v1/jobs?')).length;
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

test('syncs never overlap: calls during a sync run one more sync after it', async () => {
  fake.calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const releases = [];
  fake.jobs = () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((r) => releases.push(r)).finally(() => inFlight--);
  };
  const a = jobSync.sync('socket');
  const b = jobSync.sync('poll');
  const c = jobSync.sync('manual');
  assert.equal(b, a, 'a second call joins the running sync');
  assert.equal(c, a);
  await settle();
  assert.equal(releases.length, 1);
  releases.shift()({ ok: true, status: 200, data: { jobs: [] } });
  await settle();
  assert.equal(releases.length, 1, 'one rerun for all the calls made during the sync');
  releases.shift()({ ok: true, status: 200, data: { jobs: [] } });
  await a;
  assert.equal(maxInFlight, 1);
  assert.equal(listCalls(), 2);
});

test('the poll runs every 20 s, backs off on network errors, resets on success, and stops while paused or signed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  fake.calls = [];
  let offline = true;
  fake.jobs = async () => {
    if (offline) throw new TypeError('fetch failed');
    return { ok: true, status: 200, data: { jobs: [] } };
  };
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };

  offline = false;
  await jobSync.start(); // start-up sync
  assert.equal(listCalls(), 1);
  await advance(19_999);
  assert.equal(listCalls(), 1);
  await advance(1);
  assert.equal(listCalls(), 2, 'polled after 20 s');

  offline = true;
  await advance(20_000); // fails: next in 40 s
  assert.equal(listCalls(), 3);
  await advance(39_999);
  assert.equal(listCalls(), 3);
  await advance(1); // fails: next in 80 s
  assert.equal(listCalls(), 4);
  await advance(79_999);
  assert.equal(listCalls(), 4);
  await advance(1); // fails: next in 2 min (cap)
  assert.equal(listCalls(), 5);
  await advance(120_000); // still capped at 2 min
  assert.equal(listCalls(), 6);
  await advance(120_000);
  assert.equal(listCalls(), 7);

  offline = false;
  await advance(120_000); // works again: back to 20 s
  assert.equal(listCalls(), 8);
  await advance(20_000);
  assert.equal(listCalls(), 9);

  jobSync.setPaused(true);
  await settle();
  const pausedAt = listCalls();
  await advance(10 * 60_000);
  assert.equal(listCalls(), pausedAt, 'no poll while paused');
  jobSync.setPaused(false); // resuming syncs at once, then polls again
  await settle();
  assert.equal(listCalls(), pausedAt + 1);
  await advance(20_000);
  assert.equal(listCalls(), pausedAt + 2);

  jobSync.stop(); // signed out
  fake.deviceId = undefined;
  const stoppedAt = listCalls();
  await advance(10 * 60_000);
  assert.equal(listCalls(), stoppedAt, 'no poll when signed out');
  fake.deviceId = 'dev_1';
});
