/*
 * DataTransfer – Service Worker für große Downloads am Handy.
 *
 * Die Seite empfängt die Daten und reicht sie Stück für Stück hierher weiter. Der Browser lädt sie wie einen
 * normalen Download direkt in den Download-Ordner – nichts sammelt sich im Arbeitsspeicher an, auch nicht bei
 * vielen Gigabyte. Zuständig nur für Adressen unter /dt-dl/ (eigener Bereich, die Seite selbst bleibt unberührt).
 *
 * Ablauf:
 *   Seite → SW   {t:'dl', id, name, size, type} + MessagePort   (Download anmelden)
 *   SW → Seite   {t:'ready'}                                    (jetzt darf die Seite /dt-dl/<id>/<name> öffnen)
 *   SW → Seite   {t:'pull'}                                     (der Browser möchte das nächste Stück)
 *   Seite → SW   {t:'data', b: ArrayBuffer} | {t:'end'} | {t:'abort'}
 */
'use strict';

/** Angemeldete Downloads, die noch nicht abgerufen wurden: id → {response, finished} */
const pending = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('message', event => {
  const m = event.data;
  const port = event.ports && event.ports[0];
  if (!m || m.t !== 'dl' || typeof m.id !== 'string' || !/^[A-Za-z0-9]{8,40}$/.test(m.id) || !port) return;

  let endStream;
  const finished = new Promise(res => { endStream = res; });
  let wanted = null;     // wartet auf das nächste Stück von der Seite

  const stream = new ReadableStream({
    start(ctrl) {
      port.onmessage = ev => {
        const d = ev.data || {};
        if (d.t === 'data') {
          ctrl.enqueue(new Uint8Array(d.b));
          if (wanted) { wanted(); wanted = null; }
        } else if (d.t === 'end') {
          ctrl.close(); endStream();
          if (wanted) { wanted(); wanted = null; }
        } else if (d.t === 'abort') {
          ctrl.error(new Error('abgebrochen')); endStream();
        }
      };
    },
    // Gegendruck: erst dann um mehr bitten, wenn der Browser wirklich weiterliest.
    pull() {
      port.postMessage({ t: 'pull' });
      return new Promise(res => { wanted = res; });
    },
    cancel() {
      port.postMessage({ t: 'cancel' });
      endStream();
    },
  }, new CountQueuingStrategy({ highWaterMark: 8 }));

  const headers = new Headers({
    // iOS nimmt die Dateiendung aus dem Typ, nicht aus dem Namen – deshalb immer ein passender Typ.
    'Content-Type': typeof m.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(m.type) ? m.type : 'application/octet-stream',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(String(m.name || 'datei')),
    'X-Content-Type-Options': 'nosniff',
  });
  // Ohne Größe brechen manche Browser (iPhone) den Download vorzeitig ab.
  if (Number.isSafeInteger(m.size) && m.size >= 0) headers.set('Content-Length', String(m.size));

  pending.set(m.id, { response: new Response(stream, { headers }), finished });
  // Nicht abgerufene Anmeldungen nach 2 Minuten vergessen.
  setTimeout(() => pending.delete(m.id), 120000);
  port.postMessage({ t: 'ready' });
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const match = url.pathname.match(/\/dt-dl\/([A-Za-z0-9]{8,40})\//);
  if (!match) return;
  const entry = pending.get(match[1]);
  if (!entry) {
    event.respondWith(new Response('Download nicht gefunden', { status: 404 }));
    return;
  }
  pending.delete(match[1]);
  event.respondWith(entry.response);
  // Safari schließt den Download erst ab, wenn der Datenstrom endet – so lange wach bleiben.
  event.waitUntil(entry.finished);
});
