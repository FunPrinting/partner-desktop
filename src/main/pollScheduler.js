'use strict';
/**
 * The fallback job-list poll (src/main/jobSync.js). Socket wake-ups are the fast path;
 * this poll only catches what a dropped socket missed.
 *
 * - One poll at a time: the next one is scheduled after the current one finishes
 *   (a setTimeout chain, not setInterval), so polls never overlap.
 * - Backoff: each failed sync (server unreachable, 5xx, 429) doubles the wait,
 *   20 s -> 40 s -> 80 s -> 2 min (cap). Any successful sync resets it to 20 s.
 * - Paused: while `shouldPoll()` is false (printing paused, signed out) no poll runs.
 *
 * No Electron dependency, so it can be tested with fake timers.
 */
const POLL_MS = 20_000;
const MAX_POLL_MS = 2 * 60_000;

/** The wait before the next poll after `failures` failed syncs in a row. */
function pollDelay(failures, base = POLL_MS, max = MAX_POLL_MS) {
  const n = Math.max(0, Math.min(Number(failures) || 0, 30));
  return Math.min(base * 2 ** n, max);
}

/**
 * Whether a sync error should slow the poll down: the server could not be reached
 * (no HTTP status: DNS, offline, timeout) or is overloaded (5xx, 429). Other HTTP
 * errors (4xx) mean the server answered, so they don't.
 */
function isBackoffError(err) {
  const status = Number(err?.status);
  if (!Number.isFinite(status) || status === 0) return true;
  return status >= 500 || status === 429;
}

/**
 * @param {object} o
 * @param {() => Promise<unknown>} o.tick       runs one sync (single-flight on its own side too)
 * @param {() => boolean} [o.shouldPoll]        false while paused or signed out
 * @param {number} [o.baseMs] @param {number} [o.maxMs]
 * @param {object} [o.timers]                   { setTimeout, clearTimeout } for tests
 */
function createPollScheduler({ tick, shouldPoll = () => true, baseMs = POLL_MS, maxMs = MAX_POLL_MS, timers = globalThis }) {
  let timer = null;
  let failures = 0;
  let running = false; // the scheduler is on (start() called, stop() not)
  let ticking = false; // a poll is in progress
  let dueAt = 0;

  const delay = () => pollDelay(failures, baseMs, maxMs);

  function clear() {
    if (timer) timers.clearTimeout(timer);
    timer = null;
    dueAt = 0;
  }

  function schedule() {
    clear();
    if (!running || ticking || !shouldPoll()) return;
    const ms = delay();
    dueAt = Date.now() + ms;
    timer = timers.setTimeout(fire, ms);
  }

  async function fire() {
    timer = null;
    dueAt = 0;
    if (!running || ticking || !shouldPoll()) return;
    ticking = true;
    try {
      await tick();
    } catch {
      // the sync records its own outcome with succeeded()/failed()
    } finally {
      ticking = false;
      schedule();
    }
  }

  return {
    /** Start (or restart) polling; the first poll is one interval from now. */
    start() {
      running = true;
      schedule();
    },
    /** Stop polling (signed out). */
    stop() {
      running = false;
      failures = 0;
      clear();
    },
    /** Re-check shouldPoll(): call after pausing or resuming. */
    refresh() {
      if (!shouldPoll()) clear();
      else if (!timer) schedule();
    },
    /** A sync reached the server: back to the normal interval. */
    succeeded() {
      if (failures === 0) return;
      failures = 0;
      // A long backoff wait is no longer needed (e.g. a socket wake-up worked)
      if (timer && dueAt - Date.now() > delay()) schedule();
    },
    /** A sync could not reach the server: wait longer before the next poll. */
    failed() {
      failures += 1;
    },
    state: () => ({ running, ticking, failures, scheduled: Boolean(timer), nextDelayMs: delay() }),
  };
}

module.exports = { createPollScheduler, pollDelay, isBackoffError, POLL_MS, MAX_POLL_MS };
