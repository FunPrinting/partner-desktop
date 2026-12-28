'use strict';
/**
 * electron-builder configuration (https://www.electron.build/configuration).
 *
 * macOS signing (see README "macOS signing"): macOS grants Local Network access, which
 * printer discovery needs, per signed app. An app left with the linker's signature shows
 * `Identifier=Electron`, `Info.plist=not bound` and never gets that permission.
 *
 *  - CSC_LINK or CSC_NAME set: `identity` is left unset, so electron-builder signs with
 *    that Developer ID Application certificate, with the hardened runtime and
 *    build/entitlements.mac.plist. It notarizes when Apple credentials are set
 *    (APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID +
 *    APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, or APPLE_KEYCHAIN_PROFILE) and skips
 *    notarizing otherwise.
 *  - Neither set: `identity: "-"`, electron-builder's documented ad-hoc signing. The whole
 *    bundle is signed as `appId` with its Info.plist bound. The hardened runtime is off
 *    because, ad-hoc, it would reject Electron's own frameworks (library validation)
 *    unless disable-library-validation were added. Ad-hoc builds can't be notarized.
 *
 * Exported as a function so electron-builder reads the environment at build time;
 * `createConfig(env)` is used by the tests (test/main/builderConfig.test.js).
 */

const APP_ID = 'com.funprinting.partner';
const ENTITLEMENTS = 'build/entitlements.mac.plist';

const has = (env, name) => typeof env[name] === 'string' && env[name].trim() !== '';

/** A Developer ID certificate was given (electron-builder's CSC_LINK / CSC_NAME). */
function hasSigningCertificate(env) {
  return has(env, 'CSC_LINK') || has(env, 'CSC_NAME');
}

/** Apple notarization credentials, in any of the forms electron-builder accepts. */
function hasNotarizeCredentials(env) {
  return (
    (has(env, 'APPLE_API_KEY') && has(env, 'APPLE_API_KEY_ID') && has(env, 'APPLE_API_ISSUER')) ||
    (has(env, 'APPLE_ID') && has(env, 'APPLE_APP_SPECIFIC_PASSWORD') && has(env, 'APPLE_TEAM_ID')) ||
    has(env, 'APPLE_KEYCHAIN_PROFILE')
  );
}

function macSigning(env) {
  if (hasSigningCertificate(env)) {
    return {
      // identity not set: electron-builder uses the CSC_LINK / CSC_NAME certificate
      hardenedRuntime: true,
      entitlements: ENTITLEMENTS,
      entitlementsInherit: ENTITLEMENTS,
      notarize: hasNotarizeCredentials(env),
    };
  }
  return {
    identity: '-',
    hardenedRuntime: false,
    entitlements: ENTITLEMENTS,
    entitlementsInherit: ENTITLEMENTS,
    notarize: false,
  };
}

function createConfig(env = process.env) {
  return {
    appId: APP_ID,
    productName: 'FunPrinting Partner',
    artifactName: 'FunPrintingPartner-Setup.${ext}',
    publish: [{ provider: 'github', owner: 'FunPrinting', repo: 'partner-desktop' }],
    directories: { output: 'dist', buildResources: 'build' },
    win: { target: 'nsis', icon: 'build/icons/icon.ico' },
    mac: {
      target: ['dmg', 'zip'],
      icon: 'build/icons/icon.icns',
      ...macSigning(env),
      extendInfo: {
        NSLocalNetworkUsageDescription: "FunPrinting Partner finds printers on your network and checks they are ready, so your shop's orders print on them.",
        NSBonjourServices: ['_ipp._tcp', '_ipps._tcp', '_pdl-datastream._tcp', '_printer._tcp'],
      },
    },
    files: [
      '**/*',
      '!native/fp-print/target/**',
      '!native/fp-print/src/**',
      '!native/fp-print/Cargo.*',
      '!native/fp-print/build.rs',
      '!test/**',
      '!scripts/**',
      '!.github/**',
      '!dist/**',
      '!electron-builder.cjs',
      // MapLibre: the window loads only dist/maplibre-gl.mjs, its worker and its CSS
      '!node_modules/maplibre-gl/{src,build}/**',
      '!node_modules/maplibre-gl/dist/*-dev.mjs',
      '!node_modules/maplibre-gl/dist/*.{map,d.ts}',
    ],
    asarUnpack: ['native/fp-print/fp-print.node', 'native/fp-print/pdfium.dll'],
    linux: { target: ['AppImage'], category: 'Utility', icon: 'build/icons' },
  };
}

module.exports = () => createConfig(process.env);
module.exports.createConfig = createConfig;
module.exports.hasSigningCertificate = hasSigningCertificate;
module.exports.hasNotarizeCredentials = hasNotarizeCredentials;
module.exports.APP_ID = APP_ID;
module.exports.ENTITLEMENTS = ENTITLEMENTS;
