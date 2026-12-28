'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPollScheduler, pollDelay, isBackoffError, POLL_MS, MAX_POLL_MS } = require('../../src/main/pollScheduler');

/** Fake setTimeout/clearTimeout: run() fires the pending timer and reports its delay. */
function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) {
      pending.set(++id, { fn, ms });
      return id;
    },
    clearTimeout(t) {
      pending.delete(t);
    },
    get count() {
      return pending.size;
    },
    get nextMs() {
      return [...pending.values()][0]?.ms;
    },
    /** Fire the (single) pending timer and wait for its tick to settle. */
    async fire() {
      const [[key, t]] = [...pending.entries()];
      pending.delete(key);
      await t.fn();
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test('the poll interval is 20 s, backing off 40 s, 80 s, then capped at 2 min', () => {
  assert.equal(POLL_MS, 20_000);
  assert.equal(MAX_POLL_MS, 120_000);
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((n) => pollDelay(n)), [20_000, 40_000, 80_000, 120_000, 120_000, 120_000]);
});

test('jobSync uses the scheduler, not a fixed 60 s interval', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'jobSync.js'), 'utf8');
  assert.doesNotMatch(src, /POLL_MS = 60_000/);
  assert.doesNotMatch(src, /setInterval\(\(\) => sync\('poll'\)/);
  assert.match(src, /createPollScheduler\(\{/);
  assert.match(src, /shouldPoll: \(\) => !paused && Boolean\(session\.getDeviceId\(\)\)/);
});

test('network errors and overloaded servers back off; other HTTP errors do not', () => {
  assert.equal(isBackoffError(new TypeError('fetch failed')), true);
  assert.equal(isBackoffError(Object.assign(new Error('x'), { status: 0 })), true);
  assert.equal(isBackoffError(Object.assign(new Error('x'), { status: 503 })), true);
  assert.equal(isBackoffError(Object.assign(new Error('x'), { status: 429 })), true);
  assert.equal(isBackoffError(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(isBackoffError(Object.assign(new Error('x'), { status: 404 })), false);
});

test('repeated failures lengthen the wait and a success resets it', async () => {
  const timers = fakeTimers();
  let outcome = 'fail';
  const p = createPollScheduler({
    timers,
    tick: async () => (outcome === 'fail' ? p.failed() : p.succeeded()),
  });
  p.start();
  assert.equal(timers.nextMs, 20_000);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    await timers.fire();
    seen.push(timers.nextMs);
  }
  assert.deepEqual(seen, [40_000, 80_000, 120_000, 120_000]);
  outcome = 'ok';
  await timers.fire();
  assert.equal(timers.nextMs, 20_000);
  assert.equal(p.state().failures, 0);
});

test('a success between polls (socket wake-up) cuts a long backoff wait short', async () => {
  const timers = fakeTimers();
  const p = createPollScheduler({ timers, tick: async () => p.failed() });
  p.start();
  await timers.fire();
  await timers.fire();
  assert.equal(timers.nextMs, 80_000);
  p.succeeded();
  assert.equal(timers.count, 1);
  assert.equal(timers.nextMs, 20_000);
});

test('single-flight: the next poll is only scheduled after the current one finishes', async () => {
  const timers = fakeTimers();
  let inFlight = 0;
  let maxInFlight = 0;
  let release;
  const p = createPollScheduler({
    timers,
    tick: () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((r) => (release = r)).finally(() => inFlight--);
    },
  });
  p.start();
  const firing = timers.fire();
  await flush();
  assert.equal(inFlight, 1);
  assert.equal(timers.count, 0, 'no poll is queued while one runs');
  // start()/refresh() during a poll don't start a parallel one either
  p.start();
  p.refresh();
  assert.equal(timers.count, 0);
  release();
  await firing;
  assert.equal(timers.count, 1);
  assert.equal(maxInFlight, 1);
});

test('a poll that throws still schedules the next one', async () => {
  const timers = fakeTimers();
  const p = createPollScheduler({ timers, tick: async () => { throw new Error('boom'); } });
  p.start();
  await timers.fire();
  assert.equal(timers.count, 1);
});

test('no polling while paused or signed out; resumes on refresh()', async () => {
  const timers = fakeTimers();
  let paused = false;
  let ticks = 0;
  const p = createPollScheduler({ timers, shouldPoll: () => !paused, tick: async () => ticks++ });
  p.start();
  assert.equal(timers.count, 1);
  paused = true;
  p.refresh();
  assert.equal(timers.count, 0, 'pausing cancels the pending poll');
  p.start();
  assert.equal(timers.count, 0, 'start() while paused schedules nothing');
  paused = false;
  p.refresh();
  assert.equal(timers.count, 1);
  await timers.fire();
  assert.equal(ticks, 1);
  p.stop();
  assert.equal(timers.count, 0, 'signed out: no poll');
  p.refresh();
  assert.equal(timers.count, 0, 'refresh() after stop() does not restart');
});

test('a poll that comes due while paused does not run', async () => {
  const timers = fakeTimers();
  let paused = false;
  let ticks = 0;
  const p = createPollScheduler({ timers, shouldPoll: () => !paused, tick: async () => ticks++ });
  p.start();
  paused = true; // paused without refresh(): the guard at fire time still holds
  await timers.fire();
  assert.equal(ticks, 0);
  assert.equal(timers.count, 0);
});
