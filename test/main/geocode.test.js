'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPartnerApi, geocodeRequest, reverseGeocodeRequest } = require('../../src/main/partnerApi');

function fakeFetch(reply) {
  const calls = [];
  const fn = async (path, opts) => {
    calls.push({ path, ...opts });
    return reply(path, opts);
  };
  fn.calls = calls;
  return fn;
}

test('geocode queries are trimmed and URL-encoded', () => {
  assert.deepEqual(geocodeRequest('  Connaught Place '), { method: 'GET', path: '/api/geo/geocode?q=Connaught%20Place' });
  assert.equal(geocodeRequest('A&B Shop #1, Sector 5/6?x=1').path, '/api/geo/geocode?q=A%26B%20Shop%20%231%2C%20Sector%205%2F6%3Fx%3D1');
  assert.equal(geocodeRequest('नैनीताल').path, `/api/geo/geocode?q=${encodeURIComponent('नैनीताल')}`);
  assert.equal(geocodeRequest('a \n\t b').path, '/api/geo/geocode?q=a%20b');
});

test('too-short, too-long and non-text queries are refused', () => {
  assert.throws(() => geocodeRequest(''), /at least 2/);
  assert.throws(() => geocodeRequest(' a '), /at least 2/);
  assert.throws(() => geocodeRequest(undefined), /at least 2/);
  assert.throws(() => geocodeRequest({ q: 'x' }), /at least 2/);
  assert.throws(() => geocodeRequest('x'.repeat(201)), /too long/);
});

test('reverse geocode sends lat and lng with 6 decimals; bad positions are refused', () => {
  assert.deepEqual(reverseGeocodeRequest(28.6139, 77.209), { method: 'GET', path: '/api/geo/reverse-geocode?lat=28.613900&lng=77.209000' });
  assert.equal(reverseGeocodeRequest('-33.8688', '151.2093').path, '/api/geo/reverse-geocode?lat=-33.868800&lng=151.209300');
  for (const [lat, lng] of [[91, 0], [0, 181], [NaN, 1], ['', 1], [null, 1], ['1&x=2', 1], [undefined, undefined]]) {
    assert.throws(() => reverseGeocodeRequest(lat, lng), /Unknown location/, `${lat},${lng}`);
  }
});

test('geocode goes through the signed-in API client and returns clean results', async () => {
  const apiFetch = fakeFetch(() => ({
    ok: true,
    status: 200,
    data: {
      success: true,
      results: [
        { label: 'India Gate, New Delhi', lat: 28.6129, lng: 77.2295, address: { street: 'Rajpath', city: 'New Delhi', state: 'Delhi', zipCode: '110001', extra: 'x' } },
        { label: 'no position', lat: 'x', lng: 1 },
        { label: 'no address', lat: '28.5', lng: '77.1' },
      ],
    },
  }));
  const api = createPartnerApi({ apiFetch });
  const r = await api.geocode('India Gate');
  assert.deepEqual(apiFetch.calls, [{ path: '/api/geo/geocode?q=India%20Gate', method: 'GET' }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.results, [
    { label: 'India Gate, New Delhi', lat: 28.6129, lng: 77.2295, address: { street: 'Rajpath', city: 'New Delhi', state: 'Delhi', zipCode: '110001' } },
    { label: 'no address', lat: 28.5, lng: 77.1, address: { street: '', city: '', state: '', zipCode: '' } },
  ]);
});

test('an invalid search is refused without calling the server', async () => {
  const apiFetch = fakeFetch(() => assert.fail('should not be called'));
  const r = await createPartnerApi({ apiFetch }).geocode(' ');
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.equal(apiFetch.calls.length, 0);
});

test('geocode errors: network, server error, not signed in', async () => {
  const offline = createPartnerApi({ apiFetch: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(await offline.geocode('Delhi'), { ok: false, status: 0, network: true, error: 'Network error. Check your internet connection.' });
  const busy = createPartnerApi({ apiFetch: async () => ({ ok: false, status: 429, data: { success: false, error: 'Too many searches' } }) });
  assert.equal((await busy.geocode('Delhi')).error, 'Too many searches');
  const signedOut = createPartnerApi({ apiFetch: async () => { throw Object.assign(new Error('x'), { name: 'NotSignedInError' }); } });
  assert.equal((await signedOut.geocode('Delhi')).status, 401);
});

test('reverse geocode goes through the API client; no match is null', async () => {
  const apiFetch = fakeFetch((path) =>
    path.includes('lat=28.613900')
      ? { ok: true, status: 200, data: { success: true, result: { label: 'Janpath', lat: 28.6139, lng: 77.209, address: { city: 'New Delhi' } } } }
      : { ok: true, status: 200, data: { success: true, result: null } }
  );
  const api = createPartnerApi({ apiFetch });
  const hit = await api.reverseGeocode(28.6139, 77.209);
  assert.deepEqual(apiFetch.calls[0], { path: '/api/geo/reverse-geocode?lat=28.613900&lng=77.209000', method: 'GET' });
  assert.deepEqual(hit, { ok: true, status: 200, result: { label: 'Janpath', lat: 28.6139, lng: 77.209, address: { street: '', city: 'New Delhi', state: '', zipCode: '' } } });
  assert.deepEqual(await api.reverseGeocode(10, 10), { ok: true, status: 200, result: null });
  assert.equal((await api.reverseGeocode(100, 10)).status, 400);
  assert.equal(apiFetch.calls.length, 2);
});
