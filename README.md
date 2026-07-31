# MeshStrike source files

MeshStrike is organized into separate HTML, CSS, JavaScript, and PWA files.

## Files

- `index.html` contains the page structure and PWA metadata.
- `styles.css` contains the responsive cyberpunk interface styling.
- `app.js` contains the Meshtastic connection, NodeDB recovery, packet protocol, demo transport, and battle logic.
- `pwa.js` registers the service worker and handles the browser install prompt.
- `service-worker.js` caches the app shell and runtime dependencies for offline use.
- `manifest.webmanifest` defines the installable app name, colors, launch behavior, and icons.
- `icons/` contains the 192px and 512px application icons.

## Running the app

Serve this folder over **HTTPS** or **localhost**. Both Web Bluetooth and service workers require a secure context.

Examples:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`.

Opening `index.html` directly with a `file://` URL can run some basic browser code, but PWA installation, service workers, and Web Bluetooth will not work correctly.

## Offline behavior

After the first successful online load, the service worker caches the core application. The interactive demo, interface, and locally saved battles can then open offline.

Live Meshtastic play requires Bluetooth. The Meshtastic web SDK is loaded from `esm.sh`; the service worker caches SDK files as they are requested, but a first-time live connection should be performed while online so those dependencies can be stored.

When a new version is deployed, change `CACHE_VERSION` near the top of `service-worker.js` so installed clients receive the updated files.

## Battle resync

The **Resync Battle** action retransmits the latest meaningful event created by the current device and sends an `RS` control packet asking the opponent to retransmit their latest event. Receiving an `RS` packet does not send another `RS`, which prevents resync loops.
