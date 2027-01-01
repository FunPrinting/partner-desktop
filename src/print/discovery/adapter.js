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
/** A cheap fingerprint of the adapters: changes when one joins, leaves or gets a new address. */
function signatureOf(interfaces) {
  return Object.entries(interfaces || {})
    .map(([name, list]) => `${name}=${(list || []).map((i) => `${i.address}/${i.cidr || i.netmask || ''}`).join(',')}`)
    .sort()
    .join(';');
}
/**
 * Where to connect for a printer host, picked once per host and cached. The cache is
 * dropped when the adapters change (signature) and entries expire after `ttlMs`.
 *
 * route(host) -> { address, localAddress, family, privateTarget }
 *   address       the IP the rule matched (host itself when it is an IP; undefined when a
 *                 name does not resolve)
 *   localAddress  the local address to bind, or undefined (the OS decides)
 *   family        4 | 6 of `address`, so a name is looked up in the same family as localAddress
 *   privateTarget the printer address is on a local network
 */
function createRoute({ interfaces = () => os.networkInterfaces(), lookup = require('node:dns').lookup, now = Date.now, ttlMs = 30_000, platform = process.platform } = {}) {
  const cache = new Map();
  let signature = null;
  async function resolve(host) {
    const bare = String(host).replace(/^\[|\]$/g, '');
    if (parseIp(bare)) return [bare];
    try {
      const list = await new Promise((ok, fail) => lookup(bare, { all: true }, (err, all) => (err ? fail(err) : ok(all))));
      return list.map((a) => a.address).sort((a, b) => Number(net.isIPv6(a)) - Number(net.isIPv6(b)));
    } catch {
      return [];
    }
  }
  async function route(host) {
    const ifs = interfaces();
    const sig = signatureOf(ifs);
    if (sig !== signature) {
      cache.clear();
      signature = sig;
    }
    const key = String(host).toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const addresses = await resolve(host);
    // The first address (IPv4 first) that is on one of our networks, else the first one
    let value = null;
    for (const address of addresses) {
      const localAddress = pickLocalAddress(ifs, address, { platform });
      if (localAddress) {
        value = { address, localAddress, family: net.isIPv6(address.split('%')[0]) ? 6 : 4, privateTarget: true };
        break;
      }
    }
    if (!value) {
      const address = addresses[0];
      value = { address, localAddress: undefined, family: address && net.isIPv6(address.split('%')[0]) ? 6 : address ? 4 : undefined, privateTarget: Boolean(address && isPrivateIp(address)) };
    }
    if (addresses.length) cache.set(key, { at: now(), value }); // unresolved names are asked again next time
    return value;
  }
  route.clear = () => cache.clear();
  return route;
}
/** The bound local address is no longer usable (adapter gone, address changed, wrong family). */
const RETRY_CODES = new Set(['EADDRNOTAVAIL', 'EINVAL']);
/** Failures that mean "nothing on this network answered" (not a refusal or a protocol error). */
const UNREACHED_CODES = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'EADDRNOTAVAIL']);
const NETWORK_MISSING = 'PRINTER_NETWORK_MISSING';
const NETWORK_MISSING_TEXT = "This computer isn't on the printer's network. Connect to the printer's Wi-Fi (DIRECT-…) or the shop network.";
/**
 * Runs `attempt(localAddress)`; if binding to that address fails (EADDRNOTAVAIL / EINVAL),
 * runs it once more without one. `attempt` may reject, or resolve { ok, code } (TCP checks).
 */
async function withLocalFallback(localAddress, attempt) {
  try {
    const out = await attempt(localAddress);
    if (localAddress && out && out.ok === false && RETRY_CODES.has(out.code)) return attempt(undefined);
    return out;
  } catch (err) {
    if (localAddress && RETRY_CODES.has(err && err.code)) return attempt(undefined);
    throw err;
  }
}
/** A private printer, no adapter on its network, and it did not answer: say so plainly. */
function isNetworkMissing(where, code) {
  return Boolean(where && where.privateTarget && !where.localAddress && UNREACHED_CODES.has(code));
}
/**
 * Extra options for net / tls / http connections to `host`: the local address to bind and,
 * for a host name, a lookup that answers with the address the rule matched (so the name is
 * not resolved again to an address on another network). Host header and TLS name stay the
 * host name.
 */
function connectOptions(host, where, localAddress) {
  const out = {};
  if (localAddress) out.localAddress = localAddress;
  const bare = String(host).replace(/^\[|\]$/g, '');
  if (localAddress && where && where.address && !parseIp(bare)) {
    const { address, family } = where;
    out.lookup = (name, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (opts && opts.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    };
  }
  return out;
}
function networkMissingError(cause) {
  return Object.assign(new Error(NETWORK_MISSING_TEXT), { code: NETWORK_MISSING, cause });
}
/** Shared by every printer connection in the app. */
const route = createRoute();
module.exports = {
  pickLocalAddress,
  isPrivateIp,
  isVirtualName,
  parseIp,
  signatureOf,
  createRoute,
  route,
  withLocalFallback,
  connectOptions,
  isNetworkMissing,
  networkMissingError,
  RETRY_CODES,
  NETWORK_MISSING,
  NETWORK_MISSING_TEXT,
};
