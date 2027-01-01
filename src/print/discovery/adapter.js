'use strict';
const os = require('node:os');
const net = require('node:net');
/**
 * Which of this computer's network adapters should talk to a printer?
 *
 * A laptop is often on several networks at once: Wi-Fi on the printer's own network
 * (Epson DIRECT-xx-EPSON is 192.168.223.0/24), a phone hotspot or Ethernet on another
 * 192.168.x network, a VPN that claims private ranges. The OS may then send printer
 * traffic out of the wrong adapter and the connection times out. The rule here picks the
 * local address on the printer's network, so connections can bind to it (`localAddress`).
 *
 *  - Only private printer addresses (10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10,
 *    fc00::/7, fe80::/10). Public addresses and loopback: null (the OS decides).
 *  - An adapter matches when the printer address is inside its network (cidr / netmask).
 *    A 0.0.0.0/0 or ::/0 range never matches (it says nothing about where the printer is).
 *  - Several matches: physical Wi-Fi / Ethernet before virtual and VPN adapters, then the
 *    longest prefix (a /24 beats a VPN's /16).
 *  - IPv6 link-local (fe80::): only an adapter with the same scope (fe80::1%en0 -> en0).
 *    Without a scope, only when exactly one adapter is a candidate.
 *  - No match: null, and the OS decides as before.
 */
const VIRTUAL =
  /^(utun|tun|tap|ppp|wg|ipsec|zt|tailscale|vethernet|vmnet|vboxnet|docker|bridge100|veth|virbr|br-|awdl|llw|anpi|gif|stf)|virtualbox|vmware|hyper-v|tailscale|zerotier|wireguard|openvpn|tap-windows|\bvpn\b|wsl|loopback|pseudo/i;
const isVirtualName = (name) => VIRTUAL.test(String(name || ''));
const familyOf = (i) => (i.family === 'IPv4' || i.family === 4 ? 4 : i.family === 'IPv6' || i.family === 6 ? 6 : 0);
/** { family, value: BigInt, scope? } or null */
function parseIp(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim().replace(/^\[|\]$/g, '');
  let scope;
  const pct = s.indexOf('%');
  if (pct >= 0) {
    scope = s.slice(pct + 1);
    s = s.slice(0, pct);
  }
  if (net.isIPv4(s)) return { family: 4, value: s.split('.').reduce((acc, o) => (acc << 8n) | BigInt(Number(o)), 0n) };
  if (!net.isIPv6(s)) return null;
  let str = s.toLowerCase();
  // Embedded IPv4 (::ffff:192.168.1.5)
  const v4 = str.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const o = v4[1].split('.').map(Number);
    str = str.slice(0, -v4[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = str.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8) return null;
  return { family: 6, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || '0', 16)), 0n), scope };
}
const bitsOf = (family) => (family === 4 ? 32 : 128);
function inRange(ip, base, prefix) {
  const shift = BigInt(bitsOf(ip.family) - prefix);
  return ip.value >> shift === base >> shift;
}
const V4_PRIVATE = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
].map(([a, p]) => [parseIp(a).value, p]);
const V6_PRIVATE = [
  ['fc00::', 7],
  ['fe80::', 10],
].map(([a, p]) => [parseIp(a).value, p]);
const isLinkLocal6 = (ip) => ip.family === 6 && inRange(ip, V6_PRIVATE[1][0], 10);
/** A printer address on a local network (not public, not loopback). */
function isPrivateIp(address) {
  const ip = typeof address === 'string' ? parseIp(address) : address;
  if (!ip) return false;
  return (ip.family === 4 ? V4_PRIVATE : V6_PRIVATE).some(([base, p]) => inRange(ip, base, p));
}
/** Prefix length from `cidr` ("192.168.1.5/24") or `netmask`; null if unknown. */
function prefixOf(i, family) {
  const fromCidr = i.cidr && Number(String(i.cidr).split('/')[1]);
  if (Number.isInteger(fromCidr)) return fromCidr;
  const mask = i.netmask && parseIp(i.netmask);
  if (!mask || mask.family !== family) return null;
  let n = 0;
  for (let b = BigInt(bitsOf(family) - 1); b >= 0n; b--) {
    if (!((mask.value >> b) & 1n)) break;
    n++;
  }
  return n;
}
/**
 * @param {object} [interfaces]  os.networkInterfaces() shape
 * @param {string} printerIp     the printer's IP address (resolve names first)
 * @param {object} [opts]
 * @param {string} [opts.platform]  process.platform: Windows binds link-local by scope number, others by adapter name
 * @returns {string|null} the local address to bind to, or null (let the OS decide)
 */
function pickLocalAddress(interfaces = os.networkInterfaces(), printerIp, { platform = process.platform } = {}) {
  const target = parseIp(printerIp);
  if (!target || !isPrivateIp(target)) return null;
  const linkLocal = isLinkLocal6(target);
  const candidates = [];
  let order = 0;
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const i of list || []) {
      order++;
      if (i.internal || familyOf(i) !== target.family) continue;
      const own = parseIp(i.address);
      if (!own) continue;
      if (linkLocal) {
        if (!isLinkLocal6(own)) continue;
        if (target.scope !== undefined && target.scope !== name && target.scope !== String(i.scopeid)) continue;
        const scope = platform === 'win32' ? i.scopeid : name;
        candidates.push({ name, local: scope === undefined ? i.address : `${i.address}%${scope}`, prefix: 64, virtual: isVirtualName(name), order });
        continue;
      }
      const prefix = prefixOf(i, target.family);
      if (!prefix || prefix > bitsOf(target.family)) continue; // unknown or /0: no information
      if (!inRange(target, own.value, prefix)) continue;
      candidates.push({ name, local: i.address, prefix, virtual: isVirtualName(name), order });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => Number(a.virtual) - Number(b.virtual) || b.prefix - a.prefix || a.order - b.order);
  // A scope-less link-local address on two physical adapters: cannot tell which one
  if (linkLocal && target.scope === undefined && candidates.length > 1 && candidates[1].virtual === candidates[0].virtual) return null;
  return candidates[0].local;
}
module.exports = { pickLocalAddress, isPrivateIp, isVirtualName, parseIp };
