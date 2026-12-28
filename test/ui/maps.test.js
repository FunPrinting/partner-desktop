'use strict';
/**
 * Static checks for the Shop page map: MapLibre from local files, OpenFreeMap in the
 * CSP (no OpenStreetMap tile server or Nominatim), and address search through the API.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function csp(html) {
  const m = read(html).match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(m, `${html} has a CSP`);
  return Object.fromEntries(
    m[1]
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([name, ...values]) => [name, values])
  );
}

test('the main window CSP allows OpenFreeMap and no OpenStreetMap tile server or Nominatim', () => {
  const raw = read('index.html').match(/content="(default-src[^"]+)"/)[1];
  const p = csp('index.html');
  assert.match(raw, /openfreemap/);
  assert.doesNotMatch(raw, /tile\.openstreetmap\.org/);
  assert.doesNotMatch(raw, /nominatim/);
  assert.ok(p['img-src'].includes('https://tiles.openfreemap.org'));
  assert.ok(p['connect-src'].includes('https://tiles.openfreemap.org'));
  assert.deepEqual(p['script-src'], ["'self'"], 'scripts only from the app');
  assert.ok(p['worker-src'].includes("'self'"), 'the MapLibre worker is a local file');
  for (const [dir, values] of Object.entries(p)) {
    assert.ok(!values.includes('*') && !values.includes('https:'), `${dir} has no wildcard host`);
    assert.ok(!values.includes("'unsafe-eval'"), `${dir} has no unsafe-eval`);
  }
});

test('MapLibre and its worker load from node_modules, never a CDN', () => {
  const mod = read('src/ui/shopMap.mjs');
  assert.match(mod, /^import \* as maplibregl from '\.\.\/\.\.\/node_modules\/maplibre-gl\/dist\/maplibre-gl\.mjs';$/m);
  assert.match(mod, /setWorkerUrl\(WORKER_URL\)/);
  assert.match(mod, /new URL\('\.\.\/\.\.\/node_modules\/maplibre-gl\/dist\/maplibre-gl-worker\.mjs', import\.meta\.url\)/);
  assert.match(mod, /https:\/\/tiles\.openfreemap\.org\/styles\/liberty/);
  assert.match(mod, /attributionControl: \{ compact: false \}/, 'attribution always visible');
  // The files it points at exist (so they are packaged with the production dependency)
  for (const f of ['maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'node_modules', 'maplibre-gl', 'dist', f)), f);
  }
  const html = read('index.html');
  assert.match(html, /<link rel="stylesheet" href="node_modules\/maplibre-gl\/dist\/maplibre-gl\.css">/);
  assert.doesNotMatch(html, /leaflet/i);
  assert.doesNotMatch(html, /<script[^>]+src="https?:/i, 'no remote scripts');
  assert.match(read('src/ui/shop.js'), /import\('\.\/shopMap\.mjs'\)/);
});

test('maplibre-gl 6 is a dependency and leaflet is gone', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.dependencies['maplibre-gl'], /^\^?6\./);
  assert.equal(pkg.dependencies.leaflet, undefined);
  assert.equal(pkg.devDependencies?.['maplibre-gl'], undefined, 'a production dependency, so it is packaged');
});

test('address search goes through the API, only on Enter or the button', () => {
  const shop = read('src/ui/shop.js');
  assert.doesNotMatch(shop, /nominatim\.openstreetmap|fetch\(`https:\/\/nominatim/i, 'no direct Nominatim call');
  assert.match(shop, /window\.electronAPI\.geocode\(q\)/);
  assert.match(shop, /window\.electronAPI\.reverseGeocode\(lat, lng\)/);
  assert.doesNotMatch(shop, /'map-search'\)\.addEventListener\('input'/, 'no search as you type');
  const preload = read('preload.js');
  assert.match(preload, /geocode: \(q\) => ipcRenderer\.invoke\('geo:geocode'/);
  assert.match(preload, /reverseGeocode: \(lat, lng\) => ipcRenderer\.invoke\('geo:reverse-geocode'/);
  const ipc = read('src/main/ipcHandlers.js');
  assert.match(ipc, /handle\('geo:geocode', \(q\) => partnerApi\.geocode\(/);
  assert.match(ipc, /handle\('geo:reverse-geocode', \(\{ lat, lng \} = \{\}\) => partnerApi\.reverseGeocode\(lat, lng\)\)/);
  // The generic proxy still only allows the partner and chat APIs
  assert.match(ipc, /const API_PATH = \/\^\\\/api\\\/\(\?:partner\|chat\)\\\//);
});

test('the pin address only fills empty fields', () => {
  const shop = read('src/ui/shop.js');
  const fill = shop.slice(shop.indexOf("$('map-address-fill').addEventListener"));
  assert.match(fill.slice(0, 400), /if \(offered\[key\] && !\$\(id\)\.value\.trim\(\)\)/);
});

test('the main window stays sandboxed with context isolation', () => {
  const win = read('src/main/window.js');
  assert.match(win, /contextIsolation: true/);
  assert.match(win, /sandbox: true/);
  assert.match(win, /nodeIntegration: false/);
});
