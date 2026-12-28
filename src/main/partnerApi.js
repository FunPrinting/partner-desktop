'use strict';
/**
 * The partner web API calls for job actions, shops and the device's shop, in one place
 * so they are easy to adjust when the server changes (FunPrinting-Web
 * /api/partner/v1/jobs/[jobId], /api/partner/shops, /api/partner/devices/self).
 *
 * `apiFetch` and `apiFetchBuffer` come from session.js (authenticated, host failover);
 * they are passed in so this module has no Electron dependency and can be tested.
 * Every function resolves (never throws) to `{ ok, status, error?, network?, ... }`.
 * `network: true` means the server could not be reached at all.
 */

const JOB_ACTIONS = new Set(['accept', 'reject', 'retry', 'reprint', 'cancel', 'dismiss_attention']);
const POSTER_SIZES = new Set(['a4', 'a5']);
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_POSTER_BYTES = 25 * 1024 * 1024;
const NETWORK_ERROR = 'Network error. Check your internet connection.';

function jobPath(jobId) {
  return `/api/partner/v1/jobs/${encodeURIComponent(jobId)}`;
}

/**
 * The request for a job action, or throws if the action or its reason is invalid.
 * cancel needs a reason of 3-200 characters; reject and reprint take an optional one.
 */
function jobActionRequest(jobId, action, { reason } = {}) {
  if (typeof jobId !== 'string' || !jobId) throw new Error('Missing job');
  if (!JOB_ACTIONS.has(action)) throw new Error('Unknown action');
  const why = typeof reason === 'string' ? reason.trim() : '';
  const body = { action };
  if (action === 'cancel') {
    if (why.length < 3 || why.length > 200) throw new Error('A reason (3-200 characters) is required to cancel');
    body.reason = why;
  } else if ((action === 'reject' || action === 'reprint') && why) {
    body.reason = why.slice(0, 200);
  }
  return { method: 'POST', path: jobPath(jobId), body };
}

function shopsRequest() {
  return { method: 'GET', path: '/api/partner/shops' };
}

/** null: "no shop" (orders from every shop print here). */
function deviceShopRequest(shopId) {
  if (shopId !== null && !(typeof shopId === 'string' && ID.test(shopId))) throw new Error('Unknown shop');
  return { method: 'PATCH', path: '/api/partner/devices/self', body: { shopId } };
}

function posterRequest(shopId, size = 'a4') {
  if (typeof shopId !== 'string' || !ID.test(shopId)) throw new Error('Unknown shop');
  const s = String(size).toLowerCase();
  if (!POSTER_SIZES.has(s)) throw new Error('Poster size must be A4 or A5');
  return { method: 'GET', path: `/api/partner/shops/${encodeURIComponent(shopId)}/poster?size=${s}` };
}

function isPdf(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function createPartnerApi({ apiFetch, apiFetchBuffer }) {
  /** Runs a request; turns thrown errors into results. */
  async function call(fetcher, req) {
    try {
      return await fetcher(req.path, { method: req.method, ...(req.body !== undefined ? { body: req.body } : {}) });
    } catch (err) {
      if (err && err.name === 'NotSignedInError') return { ok: false, status: 401, data: { error: 'Not signed in' } };
      return { ok: false, status: 0, network: true, data: { error: NETWORK_ERROR } };
    }
  }

  function failure(res, fallback) {
    return {
      ok: false,
      status: res.status,
      network: Boolean(res.network),
      error: res.data?.error || (res.status ? `${fallback} (${res.status})` : NETWORK_ERROR),
    };
  }

  async function jobAction(jobId, action, opts = {}) {
    let req;
    try {
      req = jobActionRequest(jobId, action, opts);
    } catch (err) {
      return { ok: false, status: 400, error: err.message };
    }
    const res = await call(apiFetch, req);
    if (!res.ok || res.data?.success === false) return failure(res, 'Request failed');
    const out = { ok: true, status: res.status, job: res.data?.job || null };
    if (action === 'cancel') {
      out.cancelled = res.data?.cancelled !== false;
      out.refundId = res.data?.refundId || null;
      out.refundPending = Boolean(res.data?.refundPending);
    }
    return out;
  }

  async function listShops() {
    const res = await call(apiFetch, shopsRequest());
    if (!res.ok || res.data?.success === false) return failure(res, 'Could not load your shops');
    const shops = Array.isArray(res.data?.shops) ? res.data.shops : [];
    return { ok: true, status: res.status, shops };
  }

  async function setDeviceShop(shopId) {
    let req;
    try {
      req = deviceShopRequest(shopId);
    } catch (err) {
      return { ok: false, status: 400, error: err.message };
    }
    const res = await call(apiFetch, req);
    if (!res.ok || res.data?.success === false) return failure(res, 'Could not save');
    return { ok: true, status: res.status, device: res.data?.device || null };
  }

  /** The shop's QR poster as a PDF buffer, downloaded through the signed-in session. */
  async function downloadPoster(shopId, size) {
    let req;
    try {
      req = posterRequest(shopId, size);
    } catch (err) {
      return { ok: false, status: 400, error: err.message };
    }
    const res = await call(apiFetchBuffer, req);
    if (!res.ok) return failure(res, 'Could not download the poster');
    if (!isPdf(res.buffer)) return { ok: false, status: res.status, error: 'The server did not send a PDF' };
    if (res.buffer.length > MAX_POSTER_BYTES) return { ok: false, status: res.status, error: 'The poster file is too large' };
    return { ok: true, status: res.status, buffer: res.buffer };
  }

  return { jobAction, listShops, setDeviceShop, downloadPoster };
}

module.exports = { createPartnerApi, jobActionRequest, shopsRequest, deviceShopRequest, posterRequest, jobPath, isPdf, JOB_ACTIONS };
