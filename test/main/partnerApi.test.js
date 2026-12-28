'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPartnerApi, jobActionRequest, deviceShopRequest, posterRequest } = require('../../src/main/partnerApi');

/** A fake session.apiFetch that records requests and answers from `reply`. */
function fakeFetch(reply = () => ({ ok: true, status: 200, data: { success: true } })) {
  const calls = [];
  const fn = async (path, opts) => {
    calls.push({ path, ...opts });
    return reply(path, opts);
  };
  fn.calls = calls;
  return fn;
}

test('job actions POST to the job with the right body', () => {
  assert.deepEqual(jobActionRequest('job_1', 'retry'), { method: 'POST', path: '/api/partner/v1/jobs/job_1', body: { action: 'retry' } });
  assert.deepEqual(jobActionRequest('job_1', 'dismiss_attention').body, { action: 'dismiss_attention' });
  assert.deepEqual(jobActionRequest('job_1', 'reprint').body, { action: 'reprint' });
  assert.deepEqual(jobActionRequest('job_1', 'reprint', { reason: '  Paper jam ' }).body, { action: 'reprint', reason: 'Paper jam' });
  assert.deepEqual(jobActionRequest('job_1', 'cancel', { reason: 'Printer broken' }).body, { action: 'cancel', reason: 'Printer broken' });
  assert.deepEqual(jobActionRequest('job_1', 'reject', { reason: 'x'.repeat(300) }).body.reason.length, 200);
  // retry and dismiss never send a reason
  assert.deepEqual(jobActionRequest('job_1', 'retry', { reason: 'ignored' }).body, { action: 'retry' });
});

test('job ids are URL-encoded', () => {
  assert.equal(jobActionRequest('a/b?c', 'retry').path, '/api/partner/v1/jobs/a%2Fb%3Fc');
});

test('cancel needs a 3-200 character reason; unknown actions are refused', () => {
  assert.throws(() => jobActionRequest('j', 'cancel'), /reason/);
  assert.throws(() => jobActionRequest('j', 'cancel', { reason: ' ab ' }), /reason/);
  assert.throws(() => jobActionRequest('j', 'cancel', { reason: 'x'.repeat(201) }), /reason/);
  assert.throws(() => jobActionRequest('j', 'claim'), /Unknown action/);
  assert.throws(() => jobActionRequest('', 'retry'), /Missing job/);
});

test('reprint uses the server action, not a local print', async () => {
  const apiFetch = fakeFetch(() => ({ ok: true, status: 200, data: { success: true, job: { jobId: 'j1', status: 'queued', reprintCount: 2 } } }));
  const api = createPartnerApi({ apiFetch });
  const r = await api.jobAction('j1', 'reprint', { reason: 'Smudged' });
  assert.deepEqual(apiFetch.calls, [{ path: '/api/partner/v1/jobs/j1', method: 'POST', body: { action: 'reprint', reason: 'Smudged' } }]);
  assert.equal(r.ok, true);
  assert.equal(r.job.reprintCount, 2);
});

test('an invalid cancel is refused without calling the server', async () => {
  const apiFetch = fakeFetch();
  const r = await createPartnerApi({ apiFetch }).jobAction('j1', 'cancel', { reason: 'no' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.equal(apiFetch.calls.length, 0);
});

test('cancel passes on refund details', async () => {
  const apiFetch = fakeFetch(() => ({ ok: true, status: 200, data: { success: true, cancelled: true, refundId: 'rfnd_1', refundPending: false, job: { jobId: 'j1', status: 'cancelled' } } }));
  const r = await createPartnerApi({ apiFetch }).jobAction('j1', 'cancel', { reason: 'Out of paper' });
  assert.deepEqual({ ok: r.ok, cancelled: r.cancelled, refundId: r.refundId, refundPending: r.refundPending }, { ok: true, cancelled: true, refundId: 'rfnd_1', refundPending: false });
});

test('server errors are passed on; a network failure is marked as such', async () => {
  const conflict = createPartnerApi({ apiFetch: fakeFetch(() => ({ ok: false, status: 409, data: { success: false, error: 'Only a printed job can be printed again' } })) });
  assert.deepEqual(await conflict.jobAction('j1', 'reprint'), { ok: false, status: 409, network: false, error: 'Only a printed job can be printed again' });

  const offline = createPartnerApi({
    apiFetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  const r = await offline.jobAction('j1', 'reprint');
  assert.equal(r.ok, false);
  assert.equal(r.network, true);
  assert.equal(r.status, 0);

  const signedOut = createPartnerApi({
    apiFetch: async () => {
      const err = new Error('Not signed in');
      err.name = 'NotSignedInError';
      throw err;
    },
  });
  const s = await signedOut.jobAction('j1', 'retry');
  assert.equal(s.status, 401);
  assert.equal(s.network, false);
});

test('shops are listed from GET /api/partner/shops', async () => {
  const shops = [{ _id: 's1', name: 'Main', code: 'MAIN', isActive: true }];
  const apiFetch = fakeFetch(() => ({ ok: true, status: 200, data: { success: true, shops } }));
  const r = await createPartnerApi({ apiFetch }).listShops();
  assert.deepEqual(apiFetch.calls, [{ path: '/api/partner/shops', method: 'GET' }]);
  assert.deepEqual(r.shops, shops);
});

test('shop assignment PATCHes /api/partner/devices/self with shopId or null', async () => {
  assert.deepEqual(deviceShopRequest('s1'), { method: 'PATCH', path: '/api/partner/devices/self', body: { shopId: 's1' } });
  assert.deepEqual(deviceShopRequest(null).body, { shopId: null });
  assert.throws(() => deviceShopRequest('../x'), /Unknown shop/);
  assert.throws(() => deviceShopRequest(undefined), /Unknown shop/);

  const apiFetch = fakeFetch();
  const api = createPartnerApi({ apiFetch });
  assert.equal((await api.setDeviceShop('s1')).ok, true);
  assert.equal((await api.setDeviceShop(null)).ok, true);
  assert.deepEqual(
    apiFetch.calls.map((c) => c.body),
    [{ shopId: 's1' }, { shopId: null }]
  );
  assert.equal(apiFetch.calls[0].method, 'PATCH');
});

test('the QR poster is downloaded through the authenticated fetch and must be a PDF', async () => {
  assert.equal(posterRequest('s1', 'A5').path, '/api/partner/shops/s1/poster?size=a5');
  assert.throws(() => posterRequest('s1', 'a3'), /A4 or A5/);
  assert.throws(() => posterRequest('s1/../x', 'a4'), /Unknown shop/);

  const pdf = Buffer.from('%PDF-1.7\n...');
  const apiFetchBuffer = fakeFetch(() => ({ ok: true, status: 200, contentType: 'application/pdf', buffer: pdf }));
  const apiFetch = fakeFetch();
  const api = createPartnerApi({ apiFetch, apiFetchBuffer });
  const r = await api.downloadPoster('s1', 'a4');
  assert.equal(r.ok, true);
  assert.equal(r.buffer, pdf);
  assert.deepEqual(apiFetchBuffer.calls, [{ path: '/api/partner/shops/s1/poster?size=a4', method: 'GET' }]);
  assert.equal(apiFetch.calls.length, 0);
  // No token or full URL is built here: only an API path goes to the session
  assert.ok(!/token|https?:/i.test(apiFetchBuffer.calls[0].path));

  const html = createPartnerApi({ apiFetch, apiFetchBuffer: async () => ({ ok: true, status: 200, buffer: Buffer.from('<html>') }) });
  assert.equal((await html.downloadPoster('s1', 'a4')).ok, false);
  const missing = createPartnerApi({ apiFetch, apiFetchBuffer: async () => ({ ok: false, status: 404, data: { error: 'Shop not found' } }) });
  assert.equal((await missing.downloadPoster('s1', 'a4')).error, 'Shop not found');
});
