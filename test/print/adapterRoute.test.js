'use strict';
/**
 * Printer connections leave through the adapter on the printer's network: the chosen
 * localAddress reaches net / tls / http, a failed bind is retried once without it, and a
 * computer with no adapter on a private printer's network gets PRINTER_NETWORK_MISSING.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const adapter = require('../../src/print/discovery/adapter');
const { createRoute, NETWORK_MISSING, NETWORK_MISSING_TEXT } = adapter;
const { connectPinned } = require('../../src/print/discovery/trust');
const { getAttributes, probeDevice, tcpOpen } = require('../../src/print/discovery/probe');
const { connectState, createReach } = require('../../src/print/discovery/reach');
const { sweep } = require('../../src/print/discovery/sweep');
const ipp = require('../../src/print/ipp');
const v4 = (cidr) => ({ family: 'IPv4', address: cidr.split('/')[0], cidr, internal: false });
const SHOP = { en0: [v4('192.168.223.5/24')], 'Ethernet 2': [v4('192.168.43.2/24')], utun3: [v4('192.168.0.9/16')] };
/** A route over fixed adapters and a fake DNS. */
function routeOver(ifs = SHOP, names = {}, extra = {}) {
  const lookups = [];
  const lookup = (name, opts, cb) => {
    lookups.push(name);
    const found = names[name];
    if (!found) return cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    cb(null, found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };
  const route = createRoute({ interfaces: () => (typeof ifs === 'function' ? ifs() : ifs), lookup, ...extra });
  return { route, lookups };
}
/** A socket that fails with `code`, or connects (and for TLS, hands over a certificate). */
function fakeSocket({ code, tls = false } = {}) {
  const s = new EventEmitter();
  s.destroy = () => undefined;
  s.setTimeout = () => undefined;
  s.getPeerCertificate = () => ({ fingerprint256: 'AB:CD:EF' });
  setImmediate(() => (code ? s.emit('error', Object.assign(new Error(code), { code })) : s.emit(tls ? 'secureConnect' : 'connect')));
  return s;
}
/** Records each connection's options; answers with the codes in order (undefined = success). */
function recorder(codes, tls) {
  const calls = [];
  const connect = (o) => {
    calls.push(o);
    return fakeSocket({ code: codes[calls.length - 1], tls });
  };
  return { calls, connect };
}
test('route: a printer name is resolved first, then matched to the adapter on its network', async () => {
  const { route, lookups } = routeOver(SHOP, { 'EPSON1A2B3C.local': ['192.168.223.1'] });
  const where = await route('EPSON1A2B3C.local');
  assert.deepEqual(where, { address: '192.168.223.1', localAddress: '192.168.223.5', family: 4, privateTarget: true });
  assert.deepEqual(lookups, ['EPSON1A2B3C.local']);
  // Of several addresses, the one on our network wins
  const two = routeOver(SHOP, { 'p.local': ['10.9.9.9', '192.168.43.7'] }).route;
  assert.equal((await two('p.local')).localAddress, '192.168.43.2');
  // A name that does not resolve: nothing to bind, not "network missing"
  const none = await route('gone.local');
  assert.equal(none.localAddress, undefined);
  assert.equal(none.privateTarget, false);
});
test('route: picked once per host, picked again when the adapters change or after 30 s', async () => {
  let ifs = SHOP;
  let t = 0;
  const { route, lookups } = routeOver(() => ifs, { 'p.local': ['192.168.223.1'] }, { now: () => t });
  await route('p.local');
  await route('P.local');
  assert.equal(lookups.length, 1, 'cached');
  ifs = { en1: [v4('192.168.223.8/24')] }; // Wi-Fi reconnected with a new address
  assert.equal((await route('p.local')).localAddress, '192.168.223.8');
  assert.equal(lookups.length, 2);
  t += 31_000;
  await route('p.local');
  assert.equal(lookups.length, 3, 'expired');
});
test('tls: connectPinned binds to the chosen adapter and keeps the printer name for TLS', async () => {
  const { route } = routeOver(SHOP, { 'epson.local': ['192.168.223.1'] });
  const { calls, connect } = recorder([], true);
  const { fingerprint } = await connectPinned({ host: 'epson.local', port: 631, route, connect });
  assert.equal(fingerprint, 'abcdef');
  assert.equal(calls[0].localAddress, '192.168.223.5');
  assert.equal(calls[0].host, 'epson.local');
  assert.equal(calls[0].servername, 'epson.local');
  // The name is not looked up again (it could resolve to another network): our address is used
  const seen = await new Promise((r) => calls[0].lookup('epson.local', {}, (err, address, family) => r({ address, family })));
  assert.deepEqual(seen, { address: '192.168.223.1', family: 4 });
});
test('tls: a bind that fails (EADDRNOTAVAIL) is retried once without localAddress', async () => {
  const { route } = routeOver();
  const { calls, connect } = recorder(['EADDRNOTAVAIL'], true);
  await connectPinned({ host: '192.168.223.1', port: 631, route, connect });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].localAddress, '192.168.223.5');
  assert.equal(calls[1].localAddress, undefined);
  // Other failures are not retried
  const other = recorder(['ECONNREFUSED'], true);
  await assert.rejects(connectPinned({ host: '192.168.223.1', port: 631, route, connect: other.connect }), (e) => e.code === 'ECONNREFUSED');
  assert.equal(other.calls.length, 1);
});
test('tls: a private printer on no network of ours that does not answer is PRINTER_NETWORK_MISSING', async () => {
  const { route } = routeOver({ en0: [v4('192.168.1.5/24')] });
  const { connect } = recorder(['EHOSTUNREACH'], true);
  await assert.rejects(connectPinned({ host: '192.168.223.1', port: 631, route, connect }), (e) => e.code === NETWORK_MISSING && e.message === NETWORK_MISSING_TEXT);
  // A public address is the OS's business: the plain error stays
  const pub = recorder(['ETIMEDOUT'], true);
  await assert.rejects(connectPinned({ host: '8.8.8.8', port: 631, route, connect: pub.connect }), (e) => e.code === 'ETIMEDOUT');
});
/** A fake http.request: fails with the listed codes, then answers an empty IPP response. */
function fakeHttp(codes = []) {
  const calls = [];
  const request = (opts, cb) => {
    calls.push(opts);
    const req = new EventEmitter();
    const code = codes[calls.length - 1];
    req.destroy = (err) => req.emit('error', err);
    req.end = () =>
      setImmediate(() => {
        if (code) return req.emit('error', Object.assign(new Error(code), { code }));
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', ipp.encode(0, 1, []).fill(0, 2, 4)); // status 0
        res.emit('end');
      });
    return req;
  };
  return { calls, request };
}
test('http: getAttributes passes localAddress and retries once without it on EINVAL', async () => {
  const { route } = routeOver();
  const ok = fakeHttp();
  await getAttributes('ipp://192.168.223.1:631/ipp/print', { request: ok.request, route });
  assert.equal(ok.calls[0].localAddress, '192.168.223.5');
  const retry = fakeHttp(['EINVAL']);
  await getAttributes('ipp://192.168.223.1:631/ipp/print', { request: retry.request, route });
  assert.deepEqual(
    retry.calls.map((c) => c.localAddress),
    ['192.168.223.5', undefined]
  );
});
test('probe: no adapter on the printer network shows the network message', async () => {
  const { route } = routeOver({ en0: [v4('192.168.1.5/24')] });
  const { request } = fakeHttp(['ETIMEDOUT', 'ETIMEDOUT']);
  const device = { name: 'EPSON', addresses: ['192.168.223.1'], protocols: { ipp: { port: 631, rp: 'ipp/print' } }, announced: {} };
  const r = await probeDevice(device, { get: (url, o) => getAttributes(url, { ...o, request, route }), tcp: async () => false });
  assert.equal(r.reachable, false);
  assert.equal(r.code, NETWORK_MISSING);
  assert.equal(r.status.message, NETWORK_MISSING_TEXT);
});
test('tcp: tcpOpen binds to the adapter and falls back once', async () => {
  const { route } = routeOver();
  const { calls, connect } = recorder(['EADDRNOTAVAIL']);
  assert.equal(await tcpOpen('192.168.223.1', 9100, 500, { route, connect }), true);
  assert.deepEqual(
    calls.map((c) => c.localAddress),
    ['192.168.223.5', undefined]
  );
});
test('reach: each address is checked from its adapter; no adapter and no answer is PRINTER_NETWORK_MISSING', async () => {
  const { route } = routeOver(SHOP, { 'epson.local': ['192.168.223.1'] });
  const { calls, connect } = recorder([undefined]);
  const lookup = (h, o, cb) => cb(null, [{ address: '192.168.223.1', family: 4 }]);
  assert.equal((await connectState('epson.local', 631, 500, lookup, { route, connect })).state, 'open');
  assert.equal(calls[0].localAddress, '192.168.223.5');
  assert.equal(calls[0].host, '192.168.223.1');
  const fallback = recorder(['EADDRNOTAVAIL', undefined]);
  assert.equal((await connectState('192.168.223.1', 631, 500, lookup, { route, connect: fallback.connect })).state, 'open');
  assert.equal(fallback.calls.length, 2);
  // Not on the printer's network
  const away = routeOver({ en0: [v4('192.168.1.5/24')] }).route;
  const lost = recorder(['ETIMEDOUT']);
  assert.equal((await connectState('192.168.223.1', 631, 500, lookup, { route: away, connect: lost.connect })).state, 'missing');
  const reach = createReach({ connect: async () => ({ state: 'missing', code: 'ETIMEDOUT' }) });
  const answer = await reach({ name: 'Epson', uri: 'ipp://192.168.223.1/ipp/print' });
  assert.deepEqual({ reachable: answer.reachable, code: answer.code, message: answer.message }, { reachable: false, code: NETWORK_MISSING, message: NETWORK_MISSING_TEXT });
  // A refusal means something is there: the usual "does not answer"
  const refused = recorder(['ECONNREFUSED']);
  assert.equal((await connectState('192.168.223.1', 631, 500, lookup, { route: away, connect: refused.connect })).state, 'closed');
});
test('sweep: each network is swept from its own adapter, the physical one where two share a /24', async () => {
  const ifs = { utun3: [v4('192.168.223.9/24')], en0: [v4('192.168.223.5/24')] };
  const from = new Set();
  await sweep({ interfaces: ifs, open: async (h, port, ms, local) => (from.add(local), false), attributes: async () => ({}) });
  assert.deepEqual([...from], ['192.168.223.5']);
});
test('ipp: requests to a network host bind to its adapter; local CUPS requests are unchanged', async () => {
  const { route } = routeOver();
  const net1 = fakeHttp();
  await ipp.request(ipp.encode(ipp.Op.GetPrinters, 1, []), { host: '192.168.223.1', route, transport: net1 });
  assert.equal(net1.calls[0].localAddress, '192.168.223.5');
  let asked = false;
  const local = fakeHttp();
  await ipp.request(ipp.encode(ipp.Op.GetPrinters, 1, []), { route: async () => ((asked = true), {}), transport: local });
  assert.equal(asked, false);
  assert.equal(local.calls[0].localAddress, undefined);
  assert.equal(local.calls[0].host, 'localhost');
});
