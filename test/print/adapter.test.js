'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickLocalAddress, isPrivateIp, isVirtualName } = require('../../src/print/discovery/adapter');
const v4 = (cidr, extra = {}) => ({ family: 'IPv4', address: cidr.split('/')[0], cidr, internal: false, ...extra });
const v6 = (cidr, scopeid, extra = {}) => ({ family: 'IPv6', address: cidr.split('/')[0], cidr, scopeid, internal: false, ...extra });
const lo = { lo0: [{ family: 'IPv4', address: '127.0.0.1', cidr: '127.0.0.1/8', internal: true }] };
test('Wi-Fi on the printer network beats Ethernet on another one', () => {
  const ifs = { ...lo, en0: [v4('192.168.223.5/24')], en1: [v4('10.0.0.5/8')] };
  assert.equal(pickLocalAddress(ifs, '192.168.223.1'), '192.168.223.5');
  assert.equal(pickLocalAddress(ifs, '10.1.2.3'), '10.0.0.5');
});
test('a phone hotspot on another 192.168 network does not take the printer', () => {
  const ifs = { 'Ethernet 2': [v4('192.168.43.2/24')], 'Wi-Fi': [v4('192.168.223.5/24')] };
  assert.equal(pickLocalAddress(ifs, '192.168.223.1'), '192.168.223.5');
  assert.equal(pickLocalAddress(ifs, '192.168.43.1'), '192.168.43.2');
});
test('a VPN claiming a wider private range loses to the Wi-Fi /24', () => {
  const ifs = { utun4: [v4('192.168.223.9/16')], en0: [v4('192.168.223.5/24')] };
  assert.equal(pickLocalAddress(ifs, '192.168.223.1'), '192.168.223.5');
  // Physical first even when the VPN range is narrower
  assert.equal(pickLocalAddress({ tailscale0: [v4('192.168.223.9/28')], en0: [v4('192.168.223.5/24')] }, '192.168.223.1'), '192.168.223.5');
  // The VPN is used when nothing else matches
  assert.equal(pickLocalAddress({ utun4: [v4('192.168.0.9/16')], en0: [v4('10.0.0.5/24')] }, '192.168.223.1'), '192.168.0.9');
  // A catch-all 0.0.0.0/0 never matches
  assert.equal(pickLocalAddress({ wg0: [v4('10.8.0.2/0')] }, '192.168.223.1'), null);
});
test('the longest prefix wins among physical adapters; netmask works without cidr', () => {
  const ifs = { en0: [v4('192.168.0.5/16')], en1: [{ family: 'IPv4', address: '192.168.223.7', netmask: '255.255.255.0', internal: false }] };
  assert.equal(pickLocalAddress(ifs, '192.168.223.1'), '192.168.223.7');
});
test('no matching adapter, a public printer address, loopback or junk: null (the OS decides)', () => {
  const ifs = { ...lo, en0: [v4('192.168.1.5/24')] };
  assert.equal(pickLocalAddress(ifs, '192.168.223.1'), null);
  assert.equal(pickLocalAddress({ en0: [v4('8.8.8.5/24')] }, '8.8.8.8'), null);
  assert.equal(pickLocalAddress(ifs, '127.0.0.1'), null);
  assert.equal(pickLocalAddress(ifs, 'printer.local'), null); // names are resolved first (see route)
  assert.equal(pickLocalAddress(ifs, undefined), null);
  assert.equal(pickLocalAddress({}, '192.168.1.9'), null);
});
test('IPv6: unique local by prefix, link-local only on the same scope', () => {
  const ifs = {
    en0: [v6('fe80::1c2:3:4:5/64', 4), v6('fd12:3456::5/64', 4)],
    en5: [v6('fe80::aa:bb/64', 9)],
  };
  assert.equal(pickLocalAddress(ifs, 'fd12:3456::9'), 'fd12:3456::5');
  assert.equal(pickLocalAddress(ifs, 'fe80::99%en5', { platform: 'darwin' }), 'fe80::aa:bb%en5');
  assert.equal(pickLocalAddress(ifs, 'fe80::99%4', { platform: 'win32' }), 'fe80::1c2:3:4:5%4');
  assert.equal(pickLocalAddress(ifs, 'fe80::99'), null); // two adapters, no scope: cannot tell
  assert.equal(pickLocalAddress({ en0: ifs.en0 }, 'fe80::99', { platform: 'linux' }), 'fe80::1c2:3:4:5%en0');
  assert.equal(pickLocalAddress(ifs, '2401:4900::1'), null);
});
test('private ranges and virtual adapter names', () => {
  for (const ip of ['10.1.1.1', '172.16.0.1', '172.31.255.1', '192.168.223.1', '169.254.3.4', 'fd00::1', 'fe80::1']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '127.0.0.1', '::1', '2401:4900::1']) assert.equal(isPrivateIp(ip), false, ip);
  for (const n of ['utun3', 'tun0', 'tap0', 'ppp0', 'wg0', 'ipsec0', 'ztabc', 'tailscale0', 'vEthernet (WSL)', 'vmnet8', 'vboxnet0', 'docker0', 'bridge100', 'VirtualBox Host-Only Network', 'VMware Network Adapter VMnet1']) assert.equal(isVirtualName(n), true, n);
  for (const n of ['en0', 'en1', 'Wi-Fi', 'Ethernet', 'Ethernet 2', 'wlan0', 'eth0', 'wlp2s0']) assert.equal(isVirtualName(n), false, n);
});
