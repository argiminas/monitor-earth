/* monitor-earth — guarda o app no aparelho para funcionar sem internet.
   Os dados (pacote .zip) ficam no IndexedDB, não aqui. */
const VERSAO = 'me-v15';
const ARQUIVOS = [
  './', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css', 'vendor/pmtiles.js',
  'icones/icone-180.png', 'icones/icone-192.png', 'icones/icone-512.png',
  'fonts/Noto Sans Regular/0-255.pbf', 'fonts/Noto Sans Regular/256-511.pbf', 'fonts/Noto Sans Regular/8192-8447.pbf',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSAO).then((c) => c.addAll(ARQUIVOS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSAO).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.endsWith('.zip')) return;
  // rede primeiro (pega atualizações), cache se estiver offline
  e.respondWith(
    // no-cache: sempre confere com o site (o iPhone não reaproveita um arquivo velho)
    fetch(e.request.mode === 'navigate' ? e.request.url : e.request, { cache: 'no-cache' })
      .then((r) => {
        if (r.ok) { const copia = r.clone(); caches.open(VERSAO).then((c) => c.put(e.request, copia)); }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
