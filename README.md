# FunPrinting Partner (desktop)

Electron app that prints a shop's paid FunPrinting orders on a local printer.

```
npm install
npm start                       # production servers
FP_WEB_URL=http://localhost:3000 FP_WSS_URL=http://localhost:8080 npm start   # local servers
npm run build                   # Windows + macOS installers (electron-builder)
```

## How it works

1. **Sign-in.** "Sign in" opens the browser at `/partner/desktop-auth` with a PKCE challenge. The page sends a one-time code back to `http://127.0.0.1:4321/callback`, and the app exchanges it for a 15-minute access token and a 30-day refresh token. Tokens are encrypted with the OS keychain (`safeStorage`) in the app's data folder and never reach the window. Shops can sign the computer out here or on the web dashboard (Signed-in apps).
2. **Jobs.** The app lists the shop's jobs (`/api/partner/v1/jobs`) on start-up, on every socket reconnect, when the socket says `jobs:available` (the fast path), and by a fallback poll every 20 s. The poll runs one at a time, backs off after network errors (20 s, 40 s, 80 s, then every 2 minutes until a sync works) and is off while printing is paused or nobody is signed in. When a printer is selected and printing isn't paused, it claims one job, prints its files one at a time, reports `printing` every 2 minutes, then `printed` (pickup orders are also marked ready for pickup) or `failed`. A job cancelled or refunded on the server is removed from the local queue.
3. **Manual acceptance.** Shops set "New orders: Print automatically / I accept each order first" in Manage Shop Profile. Orders to accept appear at the top with Accept and Decline (declining refunds the customer). The app shows a system notification for each new one.
4. **Errors** go to the web app's error log (`/api/errors`, shown in `/admin/errors`), tied to the shop.

Server side: FunPrinting-Web `docs/PRINT_JOBS.md` and `docs/PARTNER_AUTH.md`.

## Pages

| Page | Purpose |
|---|---|
| **Jobs** | Printing on this computer (with progress), orders to accept (Accept / Decline with an optional reason), waiting jobs, jobs on other devices, each with its shop name. Failed jobs and jobs that need attention show the last error and how often they failed, with **Retry**, **Cancel & refund** (a reason is required; online payments are refunded automatically, Cash on Pickup orders are just cancelled) and **Mark handled**. Pause / resume and refresh. The sidebar shows how many orders need your OK. |
| **Orders** | Every order with Open / Done / All, search by order, file or customer, "Move to…" status changes. Click an order to open its window (summary, customer, preview, status buttons, download, the print job's tools, and **Print again** for printed orders). Print again asks the server to reprint (`reprint` job action): it is logged, counted ("Printed again 2 times") and printed by a shop computer through the normal job flow. Only when the server can't be reached does the app offer to print on this computer, and it says that reprint is not logged. Cash on Pickup: only the shop confirms the cash (**Collected** → "Cash received", `POST /api/partner/orders/{id}/cod` with `mark_collected`); the customer scanning the slip QR does not mark it paid. Works offline from the last saved list. |
| **Shop** | Earnings, your shops with their code and a **QR poster** (A4 / A5 PDF, downloaded through the signed-in session and opened in the system PDF viewer), taking orders, acceptance mode, business details, prices, phone numbers, map location (MapLibre with OpenFreeMap tiles: search, my location, click or drag the pin, your other shops shown as grey pins; the address of a dropped pin can fill empty address fields), delivery points. Address search goes through the FunPrinting API (`/api/geo/geocode`, `/api/geo/reverse-geocode`), never straight to Nominatim. |
| **Settings** | Account and sign-out, **This computer is at** (the shop this computer prints for, saved on the server with `PATCH /api/partner/devices/self`; with several shops and none chosen, orders from all shops print here), printer, options below, updates, developer mode (adds a Logs page), clear app data. |

Keyboard: Ctrl/⌘ + 1–4 switch pages.

## Options

Defaults keep the earlier behaviour; the rest are opt-in. Saved in `prefs.json` in the app's data folder.

| Option | Default |
|---|---|
| Print an order summary sheet on multi-page orders | On |
| Mark pickup orders ready after printing | On |
| Notify me about orders to accept | On |
| Play a sound for orders to accept | Off |
| Appearance: System / Light / Dark | System |
| Open at login (macOS, Windows) | Off |
| Keep printing when the window is closed (tray / menu bar icon with Pause and Quit) | Off |
| Developer mode (Logs page) | Off |

## Design

Same design tokens as the mobile app: neutral surfaces, brand indigo on content only, light and dark mode. The sidebar uses the platform material (translucent sidebar on macOS, Mica on Windows 11 22H2+). System fonts (SF Pro, Segoe UI Variable), visible keyboard focus, labelled controls, 34 px+ click targets, reduced motion respected. No CDN: MapLibre GL JS (and its web worker) is bundled from `node_modules/maplibre-gl` and a Content Security Policy limits what the windows can load (map style, tiles, fonts and sprites from `tiles.openfreemap.org` only).

## Edge cases handled

| Situation | Behaviour |
|---|---|
| App closed or offline | Jobs wait on the server; nothing is pushed and lost. Finished-job reports are saved and sent when back online. |
| Restart mid-job | The job resumes only after the server confirms it is still this computer's; files already printed are skipped. |
| Entries left by the earlier app version | Not printed (they may be old). The orders are still under Manage Orders, with "Print again". |
| Wi-Fi printer not set up yet | Settings → **Found on your network** lists it with colour, double-sided and paper sizes. **Add** sets it up in the OS: macOS and Linux with `lpadmin -m everywhere` (driverless, by the printer's `.local` name so a new IP address keeps working); Windows with `Add-Printer -IppURL` (the built-in IPP Class Driver) after one permission prompt. IPP printers switch on straight away. Printers without IPP (raw 9100 / LPD) need their manufacturer's driver on this computer and stay off until a test page prints. |
| Wi-Fi printer switched off, or got a new IP address | It shows offline within 15 seconds (the app opens its port itself; the OS keeps saying "Ready"). On macOS and Linux an offline queue whose printer shows up at another address offers **Update address**. |
| Computer on several networks at once (Wi-Fi on the printer's `DIRECT-xx-EPSON` network plus a phone hotspot or Ethernet on another `192.168.x` range, or a VPN that claims private ranges) | The app's own printer connections (finding printers, reading their properties, the certificate check, the "is it on" check, the address sweep) leave through the adapter on the printer's network, so they don't time out on the wrong one. The rule (`src/print/discovery/adapter.js`): a `.local` or other name is looked up first; the adapter whose network (cidr / netmask) contains the printer's private address wins; physical Wi-Fi / Ethernet before virtual or VPN adapters (`utun`, `tun`, `tap`, `ppp`, `wg`, `ipsec`, `zt`, Tailscale, `vEthernet`, `vmnet`, `vboxnet`, `docker`, `bridge100`, ...), then the longest prefix (a Wi-Fi /24 beats a VPN /16; a `0.0.0.0/0` range never counts); IPv6 link-local only on the same interface. No match, or a public address: the OS chooses, as before. The choice is kept per printer and made again when the adapters change or after 30 s. If the bound address stops working (`EADDRNOTAVAIL` / `EINVAL`, e.g. Wi-Fi just reconnected), the connection is retried once without it. A printer on a private address that none of this computer's networks contains, and that does not answer, shows "This computer isn't on the printer's network. Connect to the printer's Wi-Fi (DIRECT-…) or the shop network." (code `PRINTER_NETWORK_MISSING`) in Settings. Printing itself goes through the OS queue (CUPS / Windows spooler), which still picks its own route. |
| Printer fails | 5 attempts with backoff, then the job is reported failed and goes back to the shop's queue; the app waits 2 minutes before taking another. |
| No printer selected, or paused | No new jobs are taken; they stay in the shop's queue for other computers. |
| Two computers in one shop | Each takes one job at a time; a claim is atomic on the server. |
| Signed out (here or from the dashboard) | The current job is handed back (here) or its lease runs out (dashboard), and the app stops. |
| Update downloaded | Installed only when nothing is printing. |
| Second app window | Only one instance runs. |

## Layout

| Path | Purpose |
|---|---|
| `main.js` | Entry point; wires the modules below |
| `src/main/config.js` | Server addresses |
| `src/main/prefs.js`, `tray.js` | Options; optional tray icon |
| `src/main/session.js`, `tokenStore.js` | Sign-in, refresh, API calls, token storage |
| `src/main/partnerApi.js` | Job actions (retry, reprint, cancel, mark handled), shops, this computer's shop, QR poster download |
| `src/main/selfTest.js`, `codeSignInfo.js` | `--self-test` report, including how the macOS app is code-signed |
| `src/main/connection.js` | Socket to the relay (change notifications only) |
| `src/main/jobSync.js` | Job API → print runner, reports, heartbeats |
| `src/main/ipcHandlers.js`, `preload.js` | IPC; the window calls the partner API through the main process |
| `src/main/errorReporter.js` | Error reports |
| `src/print/` | Print engine: router, runner, tracker, printer registry. Windows uses the `native/fp-print` add-on (PDFium to GDI); macOS and Linux use CUPS. Mixed colour is split into same-colour PDFs |
| `src/print/discovery/` | Finds Wi-Fi printers on the network (mDNS: IPP, IPPS, raw 9100, LPD), merges them to one entry per printer, reads their properties over IPP, matches them to printers already set up, and notices a printer that stopped answering or moved to a new address. `adapter.js` picks the network adapter for each printer connection |
| `src/print/engines/cupsSetup.js`, `windowsSetup.js` | Setting a found printer up in the OS (the **Add** button) |
| `native/fp-print/` | Rust add-on for Windows printing |
| `src/ui/` | Window scripts: `app.js` (shell), `jobs.js`, `orders.js`, `shop.js`, `settings.js`, `orderWindow.js`, `util.js`, `jobTools.js` (which job buttons show, tested), `styles.css` |

## macOS signing

macOS only lets an app use the local network (finding Wi-Fi printers over Bonjour, checking a printer is on) after the user allows it under **System Settings → Privacy & Security → Local Network**. macOS keys that permission to the app's code signature. A build that is not signed as this app (the bundle keeps the Electron binary's linker signature: `codesign -dv` shows `Identifier=Electron`, `Signature=adhoc`, `Info.plist=not bound`) never appears in that list, so every connection to a printer fails with `EHOSTUNREACH` and Settings says "No printers found" even though other programs on the Mac see the printer. The application firewall is not involved: it only filters incoming connections.

The build config is `electron-builder.cjs` (not `package.json`, so it can read the environment):

| Environment | Result |
|---|---|
| Nothing set | Ad-hoc signature (`identity: "-"`) over the whole bundle: identifier `com.funprinting.partner`, Info.plist bound. Local Network works on the Mac that installs it, but macOS asks again after every update (an ad-hoc signature changes with every build) and Gatekeeper warns on other Macs. No hardened runtime (with an ad-hoc signature it would reject Electron's frameworks), not notarized. Fine for testing. |
| `CSC_LINK` (+ `CSC_KEY_PASSWORD`) or `CSC_NAME` | Signed with your **Developer ID Application** certificate, hardened runtime on, entitlements from `build/entitlements.mac.plist` (only `com.apple.security.cs.allow-jit`, which V8 needs; the `network.client/server` entitlements only apply to sandboxed apps). |
| …plus Apple credentials | Also notarized and stapled by electron-builder's built-in notarization. Any one of: `APPLE_API_KEY` (path to the `.p8` key), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` (recommended); or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`; or `APPLE_KEYCHAIN_PROFILE` (+ `APPLE_KEYCHAIN`). Without them notarizing is skipped. |

Release build on a Mac:

```
export CSC_LINK=/path/to/DeveloperID_Application.p12 CSC_KEY_PASSWORD=…        # or CSC_NAME="Your Company (TEAMID)" if it is in the keychain
export APPLE_API_KEY=/path/to/AuthKey_XXXX.p8 APPLE_API_KEY_ID=XXXX APPLE_API_ISSUER=…
npx electron-builder --mac
```

In GitHub Actions, store these as secrets and pass them as `env` to the "Build macOS App" step (`CSC_LINK` may be the base64 of the `.p12`).

Check a build (or an installed app):

```
codesign -dv --verbose=2 "/Applications/FunPrinting Partner.app"   # Identifier=com.funprinting.partner, Authority=Developer ID Application: …, flags=…(runtime)
spctl -a -vv "/Applications/FunPrinting Partner.app"               # accepted, source=Notarized Developer ID
"/Applications/FunPrinting Partner.app/Contents/MacOS/FunPrinting Partner" --self-test
```

`--self-test` prints a `codesign:` line (identifier, signature, whether Info.plist is bound, hardened runtime) to stderr and includes it as `codeSign` in its JSON report. After installing a properly signed build, open it once and allow Local Network when macOS asks; if the earlier unsigned copy was allowed, remove it from the list.
