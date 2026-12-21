'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../src/main/config');

describe('main/config multi-domain fallback', () => {
  beforeEach(() => {
    config.setActiveWebUrl(config.WEB_URL);
  });

  it('keeps funprinting.store primary with both Vercel URLs as fallbacks', () => {
    assert.deepEqual(config.WEB_URLS, [
      'https://www.funprinting.store',
      'https://funprintingstore.vercel.app',
      'https://fun-printing.vercel.app',
    ]);
    assert.equal(config.WEB_URL, 'https://www.funprinting.store');
  });

  it('fails over to Vercel domain on network error and remembers active host', async () => {
    const calls = [];
    const res = await config.fetchWeb('/api/partner/v1/jobs', {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.startsWith('https://www.funprinting.store')) {
          throw new TypeError('fetch failed');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [
      'https://www.funprinting.store/api/partner/v1/jobs',
      'https://funprintingstore.vercel.app/api/partner/v1/jobs',
    ]);
    assert.equal(config.getActiveWebUrl(), 'https://funprintingstore.vercel.app');
  });

  it('does not fail over on API HTTP errors like 401', async () => {
    const calls = [];
    const res = await config.fetchWeb('/api/partner/v1/jobs', {
      fetchImpl: async (url) => {
        calls.push(url);
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(calls, ['https://www.funprinting.store/api/partner/v1/jobs']);
  });
});
