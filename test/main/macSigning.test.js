'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const builder = require('../../electron-builder.cjs');
const { parseCodesign, appBundlePath, describeCodeSign } = require('../../src/main/codeSignInfo');

/** Every .js / .html file of the app (not node_modules, dist or tests). */
function appFiles(dir = ROOT, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', 'test', 'native'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) appFiles(p, out);
    else if (/\.(c?js|html)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('the macOS firewall registration is gone', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'src/main/firewall.js')), false);
  for (const file of appFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /require\([^)]*firewall/, `${path.relative(ROOT, file)} imports firewall.js`);
    assert.doesNotMatch(text, /socketfilterfw/, `${path.relative(ROOT, file)} uses socketfilterfw`);
  }
});

test('package.json has no "build" key, so electron-builder.cjs is used', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build, undefined);
  assert.equal(typeof builder, 'function');
});

test('electron-builder config: appId and Local Network Info.plist keys', () => {
  const cfg = builder.createConfig({});
  assert.equal(cfg.appId, 'com.funprinting.partner');
  assert.match(cfg.mac.extendInfo.NSLocalNetworkUsageDescription, /printers/);
  for (const s of ['_ipp._tcp', '_ipps._tcp']) assert.ok(cfg.mac.extendInfo.NSBonjourServices.includes(s));
  assert.ok(cfg.files.includes('!electron-builder.cjs'));
});

test('no certificate: ad-hoc signed as the app (identity "-"), no hardened runtime, no notarizing', () => {
  const mac = builder.createConfig({ APPLE_API_KEY: 'k', APPLE_API_KEY_ID: 'i', APPLE_API_ISSUER: 'x' }).mac;
  assert.equal(mac.identity, '-');
  assert.notEqual(mac.identity, null); // null would leave the bundle unsigned (Identifier=Electron)
  assert.equal(mac.hardenedRuntime, false);
  assert.equal(mac.notarize, false);
});

test('CSC_LINK / CSC_NAME: the Developer ID is used, with hardened runtime and entitlements', () => {
  for (const env of [{ CSC_LINK: '/certs/devid.p12' }, { CSC_NAME: 'FunPrinting (ABCDE12345)' }]) {
    const mac = builder.createConfig(env).mac;
    assert.equal('identity' in mac, false, 'identity must be unset so electron-builder picks the certificate');
    assert.equal(mac.hardenedRuntime, true);
    assert.equal(mac.entitlements, 'build/entitlements.mac.plist');
    assert.equal(mac.entitlementsInherit, 'build/entitlements.mac.plist');
    assert.equal(mac.notarize, false, 'no Apple credentials: notarizing is skipped');
  }
  assert.equal(builder.createConfig({ CSC_LINK: '  ' }).mac.identity, '-');
});

test('notarizes only when Apple credentials are complete', () => {
  const signed = { CSC_LINK: 'x' };
  assert.equal(builder.createConfig({ ...signed, APPLE_API_KEY: 'k', APPLE_API_KEY_ID: 'i', APPLE_API_ISSUER: 'x' }).mac.notarize, true);
  assert.equal(builder.createConfig({ ...signed, APPLE_ID: 'a', APPLE_APP_SPECIFIC_PASSWORD: 'p', APPLE_TEAM_ID: 't' }).mac.notarize, true);
  assert.equal(builder.createConfig({ ...signed, APPLE_KEYCHAIN_PROFILE: 'fp' }).mac.notarize, true);
  assert.equal(builder.createConfig({ ...signed, APPLE_ID: 'a' }).mac.notarize, false);
});

test('the entitlements file exists and holds only allow-jit', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'build/entitlements.mac.plist'), 'utf8');
  const keys = [...xml.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(keys, ['com.apple.security.cs.allow-jit']);
  assert.match(xml, /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
});

test('codesign output: a linker-signed Electron bundle is flagged', () => {
  const broken = parseCodesign(`Executable=/Applications/FunPrinting Partner.app/Contents/MacOS/FunPrinting Partner
Identifier=Electron
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=392 flags=0x20002(adhoc,linker-signed) hashes=9+0 location=embedded
Signature=adhoc
Info.plist=not bound
TeamIdentifier=not set
Sealed Resources=none
Internal requirements=none`);
  assert.deepEqual(
    { identifier: broken.identifier, signature: broken.signature, infoPlistBound: broken.infoPlistBound, hardenedRuntime: broken.hardenedRuntime },
    { identifier: 'Electron', signature: 'adhoc', infoPlistBound: false, hardenedRuntime: false }
  );
  assert.match(describeCodeSign(broken, 'com.funprinting.partner'), /NOT SIGNED AS THIS APP/);
});

test('codesign output: a Developer ID build with hardened runtime', () => {
  const good = parseCodesign(`Executable=/Applications/FunPrinting Partner.app/Contents/MacOS/FunPrinting Partner
Identifier=com.funprinting.partner
Format=app bundle with Mach-O universal (x86_64 arm64)
CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=28+7 location=embedded
Signature size=9045
Authority=Developer ID Application: FunPrinting (ABCDE12345)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=1 Jan 2026 at 10:00:00
Info.plist entries=32
TeamIdentifier=ABCDE12345
Runtime Version=14.0.0`);
  assert.equal(good.identifier, 'com.funprinting.partner');
  assert.equal(good.signature, 'Developer ID Application: FunPrinting (ABCDE12345)');
  assert.equal(good.teamId, 'ABCDE12345');
  assert.equal(good.infoPlistBound, true);
  assert.equal(good.hardenedRuntime, true);
  assert.match(describeCodeSign(good, 'com.funprinting.partner'), /-> OK$/);
});

test('the app bundle is found from the executable path', () => {
  assert.equal(appBundlePath('/Applications/FunPrinting Partner.app/Contents/MacOS/FunPrinting Partner'), '/Applications/FunPrinting Partner.app');
  assert.equal(appBundlePath('/usr/local/bin/node'), null);
});
