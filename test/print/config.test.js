'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../src/main/config');

describe('main/config multi-domain fallback', () => {
  beforeEach(() => {
    config.setActiveWebUrl(config.WEB_URL);
  });

  it('defaults to funprintingstore.vercel.app first with fallbacks', () => {
    assert.deepEqual(config.WEB_URLS, [
      'https://funprintingstore.vercel.app',
      'https://fun-printing.vercel.app',
      'https://www.funprinting.store',
    ]);
    assert.equal(config.WEB_URL, 'https://funprintingstore.vercel.app');
  });

  it('fails over on network error and non-JSON 404 (e.g. parked domain nginx) and remembers active host', async () => {
    const calls = [];
    const res = await config.fetchWeb('/api/partner/v1/jobs', {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.startsWith('https://funprintingstore.vercel.app')) {
          return new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [
      'https://funprintingstore.vercel.app/api/partner/v1/jobs',
      'https://fun-printing.vercel.app/api/partner/v1/jobs',
    ]);
    assert.equal(config.getActiveWebUrl(), 'https://fun-printing.vercel.app');
  });

  it('does not fail over on JSON API HTTP errors like 401', async () => {
    const calls = [];
    const res = await config.fetchWeb('/api/partner/v1/jobs', {
      fetchImpl: async (url) => {
        calls.push(url);
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(calls, ['https://funprintingstore.vercel.app/api/partner/v1/jobs']);
  });
});
