/**
 * Server addresses. Primary domain stays https://www.funprinting.store with automatic
 * fallback to https://funprintingstore.vercel.app and https://fun-printing.vercel.app
 * if the primary host is unreachable. Override for staging or local development:
 *   FP_WEB_URL=http://localhost:3000 FP_WSS_URL=http://localhost:8080 npm start
 */

const DEFAULT_WEB_URLS = [
  'https://www.funprinting.store',
  'https://funprintingstore.vercel.app',
  'https://fun-printing.vercel.app',
];

const GATEWAY_DOWN_STATUSES = new Set([521, 522, 523, 525, 526, 530]);

function trimSlash(url) {
  return String(url).trim().replace(/\/+$/, '');
}

function buildWebUrls() {
  const listEnv = (process.env.FP_WEB_URLS || '')
    .split(',')
    .map(trimSlash)
    .filter(Boolean);
  if (listEnv.length) return Array.from(new Set(listEnv));
  if (process.env.FP_WEB_URL) return [trimSlash(process.env.FP_WEB_URL)];
  return [...DEFAULT_WEB_URLS];
}

const WEB_URLS = buildWebUrls();
const WEB_URL = WEB_URLS[0];
const WSS_URL = trimSlash(process.env.FP_WSS_URL || process.env.WSS_URL || 'https://funprinting-wss.onrender.com');

let activeWebUrl = WEB_URL;

function getActiveWebUrl() {
  return activeWebUrl;
}

function setActiveWebUrl(url) {
  const clean = trimSlash(url);
  if (WEB_URLS.includes(clean)) activeWebUrl = clean;
}

function orderedCandidates() {
  return [activeWebUrl, ...WEB_URLS.filter((u) => u !== activeWebUrl)];
}

/**
 * Fetches `path` against the active web URL, failing over across WEB_URLS only on
 * network/timeout or Cloudflare origin-down (521-530) errors.
 */
async function fetchWeb(path, { timeoutMs = 20_000, fetchImpl = globalThis.fetch, ...init } = {}) {
  const candidates = orderedCandidates();
  let lastErr;
  let lastRes;
  for (let i = 0; i < candidates.length; i++) {
    const base = candidates[i];
    try {
      const res = await fetchImpl(`${base}${path}`, {
        ...init,
        signal: init.signal || AbortSignal.timeout(timeoutMs),
      });
      if (GATEWAY_DOWN_STATUSES.has(res.status) && i < candidates.length - 1) {
        lastRes = res;
        continue;
      }
      activeWebUrl = base;
      return res;
    } catch (err) {
      if (init.signal?.aborted) throw err;
      lastErr = err;
    }
  }
  if (lastRes) return lastRes;
  throw lastErr;
}

/** Probes WEB_URLS so browser-based flows (like PKCE sign-in) open a reachable host. */
async function resolveReachableWebUrl(timeoutMs = 4_000, fetchImpl = globalThis.fetch) {
  const candidates = orderedCandidates();
  for (const base of candidates) {
    try {
      const res = await fetchImpl(`${base}/api/pricing`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!GATEWAY_DOWN_STATUSES.has(res.status)) {
        activeWebUrl = base;
        return base;
      }
    } catch {
      // try next domain
    }
  }
  return activeWebUrl;
}

// Sign-in callback. The web app only accepts this exact address for desktop sign-in.
const CALLBACK_HOST = '127.0.0.1';
const CALLBACK_PORT = 4321;
const CALLBACK_URL = `http://${CALLBACK_HOST}:${CALLBACK_PORT}/callback`;

module.exports = {
  WEB_URL,
  WEB_URLS,
  WSS_URL,
  CALLBACK_HOST,
  CALLBACK_PORT,
  CALLBACK_URL,
  getActiveWebUrl,
  setActiveWebUrl,
  fetchWeb,
  resolveReachableWebUrl,
};
