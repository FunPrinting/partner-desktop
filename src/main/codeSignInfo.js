'use strict';
/**
 * How this macOS app bundle is code-signed, from `codesign -dv` (for --self-test).
 *
 * macOS Local Network privacy grants access per signed app. A build that is not signed
 * as itself (codesign shows Identifier=Electron, Signature=adhoc, Info.plist=not bound)
 * never gets the permission, so printer discovery fails with EHOSTUNREACH.
 * A good build shows Identifier=com.funprinting.partner and an Info.plist that is bound;
 * a release also shows a Developer ID authority and the hardened runtime flag.
 */
const path = require('node:path');
const { execFile } = require('node:child_process');

/** The .app folder that contains `execPath` (…/X.app/Contents/MacOS/X), or null. */
function appBundlePath(execPath = process.execPath) {
  const parts = path.resolve(execPath).split(path.sep);
  const i = parts.findLastIndex((p) => p.endsWith('.app'));
  return i > 0 ? parts.slice(0, i + 1).join(path.sep) : null;
}

/** Parses `codesign -dv --verbose=2` output (it is written to stderr). */
function parseCodesign(text) {
  const out = String(text || '');
  const field = (name) => {
    const m = out.match(new RegExp(`^${name}=(.*)$`, 'm'));
    return m ? m[1].trim() : null;
  };
  const authorities = [...out.matchAll(/^Authority=(.*)$/gm)].map((m) => m[1].trim());
  const sig = field('Signature');
  const signature = sig === 'adhoc' ? 'adhoc' : authorities.length ? authorities[0] : out.includes('code object is not signed') ? 'unsigned' : sig;
  const flags = (out.match(/flags=(0x[0-9a-f]+(?:\([^)]*\))?)/i) || [])[1] || null;
  const plist = field('Info.plist');
  const plistEntries = out.match(/^Info\.plist entries=(\d+)/m);
  return {
    identifier: field('Identifier'),
    signature,
    teamId: field('TeamIdentifier'),
    infoPlistBound: plistEntries ? true : plist === 'not bound' ? false : null,
    hardenedRuntime: /flags=0x[0-9a-f]+\([^)]*\bruntime\b/i.test(out),
    flags,
  };
}

/** { identifier, signature, teamId, infoPlistBound, hardenedRuntime } for the running app on macOS. */
function readCodeSign({ execPath = process.execPath, run = execFile, timeoutMs = 10_000 } = {}) {
  if (process.platform !== 'darwin') return Promise.resolve({ skipped: 'not macOS' });
  const bundle = appBundlePath(execPath);
  if (!bundle) return Promise.resolve({ skipped: 'not running from an .app bundle', execPath });
  return new Promise((resolve) => {
    run('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], { timeout: timeoutMs }, (err, stdout, stderr) => {
      const text = `${stdout || ''}${stderr || ''}`;
      if (err && !/Identifier=|not signed/.test(text)) {
        resolve({ bundle, error: (text.trim() || err.message).slice(0, 300) });
        return;
      }
      resolve({ bundle, ...parseCodesign(text) });
    });
  });
}

/**
 * One line for people: "codesign: Identifier=com.funprinting.partner Signature=Developer ID
 * Application: … Info.plist=bound runtime=yes → OK" (or what is wrong).
 */
function describeCodeSign(info, appId) {
  if (!info || info.skipped) return `codesign: skipped (${info?.skipped || 'unknown'})`;
  if (info.error) return `codesign: could not read (${info.error})`;
  const problems = [];
  if (appId && info.identifier !== appId) problems.push(`identifier should be ${appId}`);
  if (info.infoPlistBound === false) problems.push('Info.plist not bound');
  if (info.signature === 'unsigned') problems.push('not signed');
  const verdict = problems.length
    ? `NOT SIGNED AS THIS APP (${problems.join('; ')}): macOS will not grant Local Network access`
    : info.signature === 'adhoc'
      ? 'OK for this Mac only (ad-hoc; not notarized)'
      : 'OK';
  return `codesign: Identifier=${info.identifier} Signature=${info.signature} Info.plist=${info.infoPlistBound ? 'bound' : 'not bound'} runtime=${info.hardenedRuntime ? 'yes' : 'no'} -> ${verdict}`;
}

module.exports = { appBundlePath, parseCodesign, readCodeSign, describeCodeSign };
