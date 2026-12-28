'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('../../src/ui/jobTools');

const job = (over) => ({ jobId: 'j1', orderId: 'o1', status: 'queued', ...over });

test('buttons per job state', () => {
  assert.deepEqual(t.jobActionsFor(job({ status: 'queued' })), []);
  assert.deepEqual(t.jobActionsFor(job({ status: 'failed' })), ['retry', 'cancel']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'failed', needsAttention: 'Failed 3 times: jam' })), ['retry', 'cancel', 'dismiss_attention']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'queued', needsAttention: 'Shop is not active' })), ['retry', 'cancel', 'dismiss_attention']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'printing', needsAttention: 'slow' })), ['dismiss_attention']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'pending_acceptance', needsAttention: 'late' })), ['dismiss_attention']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'printed' })), ['reprint']);
  assert.deepEqual(t.jobActionsFor(job({ status: 'cancelled', needsAttention: 'x' })), []);
  assert.deepEqual(t.jobActionsFor(null), []);
});

test('no tools for the job this computer is printing now', () => {
  assert.deepEqual(t.jobActionsFor(job({ status: 'failed', needsAttention: 'x' }), { currentJobId: 'j1' }), []);
  assert.deepEqual(t.jobActionsFor(job({ status: 'failed' }), { currentJobId: 'other' }), ['retry', 'cancel']);
});

test('every action has a label', () => {
  for (const a of ['retry', 'cancel', 'dismiss_attention', 'reprint']) assert.ok(t.JOB_ACTION_LABEL[a]);
  assert.equal(t.JOB_ACTION_LABEL.cancel, 'Cancel & refund');
  assert.equal(t.JOB_ACTION_LABEL.dismiss_attention, 'Mark handled');
});

test('problem and reprint text', () => {
  assert.equal(t.jobProblemText(job({ failureCount: 3, lastError: 'Paper jam', needsAttention: 'Failed 3 times: Paper jam' })), 'Failed 3 times · Paper jam');
  assert.equal(t.jobProblemText(job({ failureCount: 1, lastError: 'Offline' })), 'Failed 1 time · Offline');
  assert.equal(t.jobProblemText(job({ needsAttention: 'Shop is not active' })), 'Shop is not active');
  assert.equal(t.jobProblemText(job({})), '');
  assert.equal(t.reprintText(job({ reprintCount: 2 })), 'Printed again 2 times');
  assert.equal(t.reprintText(job({ reprintCount: 0 })), '');
});

test('cancel text: online orders are refunded automatically, COD is just cancelled', () => {
  assert.match(t.cancelExplanation('online'), /refunded automatically/);
  assert.match(t.cancelExplanation('cod'), /just cancelled/);
  assert.doesNotMatch(t.cancelExplanation('cod'), /refund/i);
  assert.equal(t.cancelResultText({ refundPending: true }, 'online'), 'Order cancelled. The refund is being processed.');
  assert.equal(t.cancelResultText({ refundId: 'r1' }, 'online'), 'Order cancelled and the customer refunded.');
  assert.equal(t.cancelResultText({ refundId: 'r1' }, 'cod'), 'Order cancelled.');
});

test('local reprint is only a fallback for network failures', () => {
  assert.equal(t.isNetworkFailure({ ok: false, status: 0, network: true }), true);
  assert.equal(t.isNetworkFailure({ ok: false, status: 409, network: false }), false);
  assert.equal(t.isNetworkFailure({ ok: false, status: 401 }), false);
  assert.equal(t.isNetworkFailure({ ok: true }), false);
});

test('Print again is offered for printed orders with a job', () => {
  assert.equal(t.canReprintOrder({ status: 'ready_for_pickup', job: { jobId: 'j', status: 'printed' } }), true);
  assert.equal(t.canReprintOrder({ status: 'printing', job: { jobId: 'j', status: 'printing' } }), false);
  assert.equal(t.canReprintOrder({ status: 'cancelled', job: { jobId: 'j', status: 'printed' } }), false);
  assert.equal(t.canReprintOrder({ status: 'printed' }), false);
});

test('shop hint when several active shops and none chosen', () => {
  const shops = [
    { _id: 'a', name: 'A', isActive: true },
    { _id: 'b', name: 'B', isActive: true },
    { _id: 'c', name: 'C', isActive: false },
  ];
  assert.deepEqual(t.activeShops(shops).map((s) => s._id), ['a', 'b']);
  assert.equal(t.deviceShopHint(shops, null), 'Orders from all shops will print here.');
  assert.equal(t.deviceShopHint(shops, 'a'), '');
  assert.equal(t.deviceShopHint([shops[0], shops[2]], null), '');
});
