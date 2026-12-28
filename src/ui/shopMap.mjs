/**
 * The Shop page map: MapLibre GL JS with OpenFreeMap vector tiles (the same stack as
 * CampusFleet, see its docs/MAPS.md). No API key, no per-load cost.
 *
 * MapLibre is bundled with the app and loaded from local files (the window's CSP is
 * script-src 'self'; nothing comes from a CDN). Its web worker is a local file too
 * (setWorkerUrl), so the CSP needs only worker-src 'self'.
 * Tiles, the style, glyphs (fonts) and sprites come from https://tiles.openfreemap.org.
 * The attribution (OpenFreeMap, OpenMapTiles, OpenStreetMap) is always shown, never collapsed.
 *
 * shop.js loads this file with import() when the Shop page opens.
 */
import * as maplibregl from '../../node_modules/maplibre-gl/dist/maplibre-gl.mjs';

export const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
export const WORKER_URL = new URL('../../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs', import.meta.url).href;
const PIN_COLOR = '#4f46e5'; // --primary
const SHOP_COLOR = '#71717a'; // other shops: neutral grey

maplibregl.setWorkerUrl(WORKER_URL);

const valid = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * @param {HTMLElement} container
 * @param {object} o
 * @param {[number, number]} o.center  [lat, lng]
 * @param {number} [o.zoom]
 * @param {(lat: number, lng: number) => void} o.onPick  the user clicked the map or dropped the pin
 */
export function createShopMap(container, { center, zoom = 13, onPick }) {
  const [lat0, lng0] = center;
  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    center: [lng0, lat0], // MapLibre wants [lng, lat]
    zoom,
    maxZoom: 19,
    attributionControl: { compact: false },
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  // Offline or a tile that fails: the lat/lng boxes still work, so only log it
  map.on('error', (e) => console.warn('Map:', e?.error?.message || e));

  const pin = new maplibregl.Marker({ color: PIN_COLOR, draggable: true }).setLngLat([lng0, lat0]).addTo(map);
  pin.getElement().title = 'Shop location';
  pin.getElement().setAttribute('aria-label', 'Shop location pin. Drag to move it, or click the map.');
  pin.on('dragend', () => {
    const p = pin.getLngLat();
    onPick(p.lat, p.lng);
  });
  map.on('click', (e) => {
    // Clicking a shop marker opens its name; it must not move the shop pin there
    if (e.originalEvent?.target?.closest?.('.maplibregl-marker')) return;
    onPick(e.lngLat.lat, e.lngLat.lng);
  });

  let shopMarkers = [];

  return {
    /** Move the pin (no event). */
    movePin(lat, lng) {
      if (valid(lat, lng)) pin.setLngLat([lng, lat]);
    },
    center(lat, lng, z) {
      if (!valid(lat, lng)) return;
      map.jumpTo({ center: [lng, lat], ...(Number.isFinite(z) ? { zoom: z } : {}) });
    },
    getZoom: () => map.getZoom(),
    /** The container changed size (e.g. the page was hidden when the map was made). */
    resize: () => map.resize(),
    /**
     * Grey markers for the partner's shops (from /api/partner/shops; location is GeoJSON
     * [lng, lat]). The name is shown as plain text, never HTML.
     */
    setShops(shops) {
      shopMarkers.forEach((m) => m.remove());
      shopMarkers = [];
      for (const sh of Array.isArray(shops) ? shops : []) {
        const c = sh?.location?.coordinates;
        const lng = Number(c?.[0]);
        const lat = Number(c?.[1]);
        if (!Array.isArray(c) || !valid(lat, lng) || (lat === 0 && lng === 0)) continue;
        const name = String(sh.name || 'Shop').slice(0, 120);
        const label = sh.isActive === false ? `${name} (inactive)` : name;
        const marker = new maplibregl.Marker({ color: SHOP_COLOR, scale: 0.8 })
          .setLngLat([lng, lat])
          .setPopup(new maplibregl.Popup({ offset: 24, closeButton: false }).setText(label))
          .addTo(map);
        const el = marker.getElement();
        el.title = label;
        el.setAttribute('aria-label', `Shop: ${label}`);
        shopMarkers.push(marker);
      }
      return shopMarkers.length;
    },
    destroy: () => map.remove(),
  };
}
