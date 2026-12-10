/* monitor-earth — visualizador (somente leitura) */
'use strict';

const $ = (s) => document.querySelector(s);
const PASTA_APP = location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '');

// ------------------------------------------------------------ armazenamento local (IndexedDB)
const DB_NOME = 'monitor-earth', DB_LOJA = 'arquivos';
function abreDB() {
  return new Promise((ok, erro) => {
    const r = indexedDB.open(DB_NOME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(DB_LOJA);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => erro(r.error);
  });
}
async function dbLer(chave) {
  const db = await abreDB();
  return new Promise((ok, erro) => {
    const q = db.transaction(DB_LOJA).objectStore(DB_LOJA).get(chave);
    q.onsuccess = () => ok(q.result);
    q.onerror = () => erro(q.error);
  });
}
async function dbGravar(chave, valor) {
  const db = await abreDB();
  return new Promise((ok, erro) => {
    const tx = db.transaction(DB_LOJA, 'readwrite');
    tx.objectStore(DB_LOJA).put(valor, chave);
    tx.oncomplete = () => ok();
    tx.onerror = () => erro(tx.error);
  });
}
async function dbChaves() {
  const db = await abreDB();
  return new Promise((ok, erro) => {
    const q = db.transaction(DB_LOJA).objectStore(DB_LOJA).getAllKeys();
    q.onsuccess = () => ok(q.result);
    q.onerror = () => erro(q.error);
  });
}
async function dbApagar(chave) {
  const db = await abreDB();
  return new Promise((ok, erro) => {
    const tx = db.transaction(DB_LOJA, 'readwrite');
    tx.objectStore(DB_LOJA).delete(chave);
    tx.oncomplete = () => ok();
    tx.onerror = () => erro(tx.error);
  });
}
function lerPref(k, padrao) { try { return localStorage.getItem(k) ?? padrao; } catch { return padrao; } }
function gravarPref(k, v) { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } }

// ------------------------------------------------------------ mapa
const BASES = {
  satelite: {
    nome: 'Satélite',
    fontes: {
      'base-img': { type: 'raster', tileSize: 256, maxzoom: 17,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Imagem © Esri, Maxar, Earthstar Geographics' },
      'base-rot': { type: 'raster', tileSize: 256, maxzoom: 17,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'] },
    },
  },
  mapa: {
    nome: 'Mapa',
    fontes: {
      'base-img': { type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], attribution: '© OpenStreetMap' },
    },
  },
  relevo: {
    nome: 'Relevo',
    fontes: {
      'base-img': { type: 'raster', tileSize: 256, maxzoom: 17,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Mapa © Esri, HERE, Garmin, OpenStreetMap' },
    },
  },
};
const ORDEM_BASES = ['satelite', 'mapa', 'relevo'];
let baseAtual = lerPref('me-base', 'satelite');

const mapa = new maplibregl.Map({
  container: 'mapa',
  style: {
    version: 8,
    glyphs: PASTA_APP + 'fonts/{fontstack}/{range}.pbf',
    sources: {},
    layers: [{ id: 'fundo', type: 'background', paint: { 'background-color': '#1b2530' } }],
  },
  center: [-49.4, -28.4], zoom: 9,
  attributionControl: { compact: true },
  dragRotate: true, pitchWithRotate: false,
  preserveDrawingBuffer: true, // permite tirar a foto da tela (Compartilhar)
});
mapa.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
const gps = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true });
mapa.addControl(gps, 'bottom-right');
let posGPS = null; // última posição do GPS (bolinha azul)
gps.on('geolocate', (e) => { posGPS = [e.coords.longitude, e.coords.latitude]; });
gps.on('trackuserlocationend', () => { /* a bolinha continua no mapa */ });
document.querySelector('.maplibregl-ctrl-geolocate')?.parentElement?.style.setProperty('display', 'none');

function aplicaBase() {
  for (const id of ['base-rot', 'base-img']) {
    if (mapa.getLayer(id)) mapa.removeLayer(id);
    if (mapa.getSource(id)) mapa.removeSource(id);
  }
  const b = BASES[baseAtual] || BASES.satelite;
  const camadas = mapa.getStyle().layers;
  // ordem: fundo, satélite offline (2012, no aparelho), satélite da internet (mais novo), rótulos, dados.
  // Com internet aparece a imagem mais nova; sem internet ela falha e aparece a offline por baixo.
  const antes = camadas.find((l) => /^(cat-|drone-|sel|pontos-|med-)/.test(l.id))?.id;
  for (const [id, fonte] of Object.entries(b.fontes)) {
    mapa.addSource(id, fonte);
    mapa.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity-transition': { duration: 1200 } } }, antes);
  }
  visibilidadeOffline();
  net.oculto = false;
  aplicaNet(false);
}

// ------------------------------------------------------------ internet fraca → usa o offline
// O satélite da internet fica por cima do offline. Se as imagens demoram para chegar (ou dão erro),
// ele some devagar e aparece o offline; a cada 15 s o app testa a internet e, quando ela fica
// boa de novo (2 testes rápidos seguidos), o satélite da internet volta devagar.
const net = { ruim: !navigator.onLine, oculto: false, desde: 0, erros: [], lentos: [], bons: 0 };
const LENTO_MS = 3500, ESPERA_MS = 6000;
function temOffline() {
  const c = mapa.getCenter();
  return satelites.some((s) => s.caixa && c.lng >= s.caixa[0] && c.lng <= s.caixa[2] && c.lat >= s.caixa[1] && c.lat <= s.caixa[3]);
}
function aplicaNet(avisar = true) {
  const esconder = net.ruim && temOffline();
  if (esconder === net.oculto) return;
  net.oculto = esconder;
  const ids = ['base-img', 'base-rot'].filter((id) => mapa.getLayer(id));
  if (esconder) {
    for (const id of ids) mapa.setPaintProperty(id, 'raster-opacity', 0);
    setTimeout(() => { if (net.oculto) for (const id of ids) mapa.getLayer(id) && mapa.setLayoutProperty(id, 'visibility', 'none'); }, 1300);
    if (avisar) aviso('Internet fraca: usando o mapa offline', 2500);
  } else {
    // volta: carrega escondido e só aparece quando as imagens chegaram
    for (const id of ids) { mapa.setPaintProperty(id, 'raster-opacity', 0); mapa.setLayoutProperty(id, 'visibility', 'visible'); }
    const t0 = Date.now();
    const mostra = () => {
      if (net.oculto) return;
      if (!mapa.isSourceLoaded('base-img') && Date.now() - t0 < 10000) return setTimeout(mostra, 300);
      for (const id of ids) mapa.getLayer(id) && mapa.setPaintProperty(id, 'raster-opacity', 1);
      if (avisar) aviso('Internet boa: satélite atualizado', 2000);
    };
    mostra();
  }
  mostraNet();
}
function mostraNet() {
  const el = $('#info-net');
  if ($('#info-tela')) $('#info-tela').textContent = tela.info;
  if (el) el.textContent = net.ruim ? 'Internet: fraca ou sem sinal — usando o que está no aparelho.' : 'Internet: boa — usando o satélite mais novo da internet.';
}
function marcaRuim() {
  if (net.ruim) return;
  net.ruim = true; net.bons = 0;
  aplicaNet();
}
function marcaBoa() {
  if (!net.ruim) return;
  net.ruim = false; net.erros = []; net.lentos = []; net.desde = 0;
  aplicaNet();
}
// imagens da internet que demoram (medido pelo próprio navegador)
if ('PerformanceObserver' in window) {
  try {
    new PerformanceObserver((lista) => {
      for (const r of lista.getEntries()) {
        if (!/arcgisonline|openstreetmap\.org/.test(r.name)) continue;
        net.lentos.push(r.duration > LENTO_MS ? 1 : 0);
        if (net.lentos.length > 8) net.lentos.shift();
        if (net.lentos.length >= 4 && net.lentos.reduce((a, b) => a + b, 0) >= net.lentos.length / 2) marcaRuim();
      }
    }).observe({ type: 'resource', buffered: false });
  } catch { /* navegador antigo */ }
}
mapa.on('dataloading', (e) => { if (e.sourceId === 'base-img' && !net.desde) net.desde = Date.now(); });
mapa.on('error', (e) => {
  if (e.sourceId !== 'base-img' && e.sourceId !== 'base-rot') return;
  const agora = Date.now();
  net.erros = net.erros.filter((t) => agora - t < 10000).concat(agora);
  if (net.erros.length >= 3) marcaRuim();
});
setInterval(() => {
  if (!mapa.getSource('base-img')) return;
  if (net.oculto || mapa.isSourceLoaded('base-img')) { net.desde = 0; return; }
  if (net.desde && Date.now() - net.desde > ESPERA_MS) marcaRuim();
}, 1000);
mapa.on('moveend', () => { if (net.ruim) aplicaNet(false); });
// teste da internet: baixa uma imagem do lugar onde o mapa está (sem usar a memória do navegador)
async function testaNet() {
  if (!net.ruim) return;
  if (!navigator.onLine) { net.bons = 0; return; }
  const c = mapa.getCenter(), z = Math.min(16, Math.max(3, Math.round(mapa.getZoom())));
  const n = 2 ** z, x = Math.floor((c.lng + 180) / 360 * n);
  const la = c.lat * Math.PI / 180, y = Math.floor((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n);
  const url = baseAtual === 'mapa' ? `https://tile.openstreetmap.org/${z}/${x}/${y}.png?t=${Date.now()}`
    : `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?t=${Date.now()}`;
  const ctl = new AbortController(), t0 = Date.now();
  const corte = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(url, { signal: ctl.signal, mode: 'cors' });
    await r.arrayBuffer();
    const ok = r.ok && Date.now() - t0 < 2000;
    net.bons = ok ? net.bons + 1 : 0;
  } catch { net.bons = 0; }
  clearTimeout(corte);
  if (net.bons >= 2) marcaBoa();
}
setInterval(testaNet, 15000);
window.addEventListener('offline', marcaRuim);
window.addEventListener('online', () => { net.bons = 1; testaNet(); });
// camadas guardadas no aparelho: aparecem por baixo da internet (sem internet, só elas)
function visibilidadeOffline() {
  const ve = (id, sim) => mapa.getLayer(id) && mapa.setLayoutProperty(id, 'visibility', sim ? 'visible' : 'none');
  for (const s of satelites) ve(s.camada, baseAtual === 'satelite');
  for (const l of mapa.getStyle().layers) {
    if (l.id.startsWith('off-ruas-')) ve(l.id, baseAtual !== 'satelite');
    if (l.id === 'off-relevo-sombra') ve(l.id, baseAtual === 'relevo');
  }
}

// ------------------------------------------------------------ satélites offline (arquivos .pmtiles salvos no aparelho)
// Pode haver vários (ex.: 9 cidades de SC, outras 3 cidades, Altamira); cada um é importado uma vez.
class FonteBlob {
  constructor(blob, chave) { this.blob = blob; this.chave = chave; }
  getKey() { return this.chave; }
  async getBytes(offset, length) {
    return { data: await this.blob.slice(offset, offset + length).arrayBuffer() };
  }
}
let protocolo = null;
const satelites = []; // {chave no aparelho, nome, mb, camada}
async function metaSatelite(blob) {
  const m = await new pmtiles.PMTiles(new FonteBlob(blob, 'meta')).getMetadata().catch(() => ({}));
  return { nome: (m.municipios || []).join(', ') || 'área', fonte: m.fonte || '' };
}
async function ativaSatelite(blob, chaveDB) {
  if (!protocolo) {
    protocolo = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', protocolo.tile);
  }
  const k = 's' + satelites.length;
  const arq = new pmtiles.PMTiles(new FonteBlob(blob, k));
  protocolo.add(arq);
  const h = await arq.getHeader();
  const meta = await metaSatelite(blob);
  const camada = 'sat-off-' + k;
  mapa.addSource(camada, { type: 'raster', url: 'pmtiles://' + k, tileSize: 256 });
  const antes = mapa.getLayer('base-img') ? 'base-img' : mapa.getStyle().layers.find((l) => /^(cat-|drone-|sel)/.test(l.id))?.id;
  mapa.addLayer({ id: camada, type: 'raster', source: camada, paint: { 'raster-fade-duration': 0 } }, antes);
  if (baseAtual !== 'satelite') mapa.setLayoutProperty(camada, 'visibility', 'none');
  satelites.push({ chave: chaveDB, nome: meta.nome, fonte: meta.fonte, mb: blob.size / 1e6, camada, caixa: [h.minLon, h.minLat, h.maxLon, h.maxLat] });
  mostraSatelites();
}
function mostraSatelites() {
  const el = $('#info-satelite');
  el.innerHTML = '';
  const itens = [...satelites.map((s) => ({ ...s, rotulo: 'Satélite offline' }))];
  if (mapaOff) itens.push({ ...mapaOff, rotulo: 'Mapa e relevo offline', mapa: true });
  if (baseOff) itens.unshift({ chave: baseOff.chave, nome: `gerada em ${baseOff.gerado}`, mb: baseOff.mb, rotulo: 'Base offline' });
  if (!itens.length) { el.textContent = 'Base offline: nenhuma (importe o base-offline_….zip)'; return; }
  for (const s of itens) {
    const linha = document.createElement('div');
    linha.className = 'sat';
    linha.innerHTML = '<span></span>';
    linha.querySelector('span').textContent = `${s.rotulo}: ${s.nome} · ${s.mb.toFixed(0)} MB`;
    if (s.chave) {
      const b = document.createElement('button');
      b.className = 'apagar-sat';
      b.textContent = '✕';
      b.title = 'Apagar do aparelho';
      b.onclick = async () => {
        if (!confirm(`Apagar "${s.rotulo}: ${s.nome}" deste aparelho?\nPara ter de novo, é só importar o arquivo outra vez.`)) return;
        if (s.chave === 'base' || s.chave === 'base-partes') {
          await apagaBaseLocal();
          gravarPref('me-base-chaves', '[]'); gravarPref('me-versao-base', '');
          gravarPref('me-base-off', '1'); // não baixa sozinha de novo (só em "Verificar agora")
        } else await dbApagar(s.chave);
        location.reload();
      };
      linha.appendChild(b);
    }
    el.appendChild(linha);
  }
}

// ------------------------------------------------------------ mapa de ruas e relevo offline (arquivo mapa-offline_….zip)
let mapaOff = null; // {chave, nome, mb}
function camadasRuas() {
  const S = 'off-ruas';
  const L = (id, type, camada, extra) => ({ id: 'off-ruas-' + id, type, source: S, 'source-layer': camada, ...extra });
  const nome = ['coalesce', ['get', 'name:pt'], ['get', 'name']];
  const tipo = ['get', 'kind'];
  const larg = (mais) => ['interpolate', ['exponential', 1.6], ['zoom'],
    7, ['match', tipo, 'highway', 1 + mais, 'major_road', 0.6 + mais, 0.2],
    12, ['match', tipo, 'highway', 3 + mais, 'major_road', 2.2 + mais, 'minor_road', 0.9 + mais, 0.6],
    16, ['match', tipo, 'highway', 10 + mais, 'major_road', 8 + mais, 'minor_road', 5 + mais, 2],
    19, ['match', tipo, 'highway', 26 + mais, 'major_road', 20 + mais, 'minor_road', 14 + mais, 4]];
  const VIAS = ['in', tipo, ['literal', ['highway', 'major_road', 'minor_road', 'other']]];
  return [
    L('terra', 'fill', 'earth', { paint: { 'fill-color': '#f2efe6' } }),
    L('cobertura', 'fill', 'landcover', { paint: { 'fill-opacity': 0.85, 'fill-color': ['match', tipo,
      'forest', '#c9e2bd', ['grassland', 'scrub'], '#dcebcd', 'farmland', '#eceed6', 'urban_area', '#e9e5dd', 'barren', '#ece4d3', '#e6eadb'] } }),
    L('uso', 'fill', 'landuse', { paint: { 'fill-opacity': 0.75, 'fill-color': ['match', tipo,
      ['park', 'forest', 'wood', 'nature_reserve', 'protected_area', 'national_park', 'garden'], '#bfdfb0',
      ['residential', 'neighbourhood'], '#e9e4dc', ['industrial', 'quarry', 'landfill'], '#e2dde6',
      ['farmland', 'farm', 'orchard', 'meadow', 'grass', 'grassland'], '#e8eed2', ['hospital', 'school', 'university'], '#f3e3e3', '#ebe8e0'] } }),
    L('agua', 'fill', 'water', { filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#a6c9e6' } }),
    L('rios', 'line', 'water', { filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': '#a6c9e6', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 14, 1.6, 18, 4] } }),
    { id: 'off-relevo-sombra', type: 'hillshade', source: 'off-relevo',
      paint: { 'hillshade-exaggeration': 0.55, 'hillshade-shadow-color': '#4a4234', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#6b5d45' } },
    L('predios', 'fill', 'buildings', { minzoom: 14, paint: { 'fill-color': '#dcd6cc', 'fill-outline-color': '#c8c1b5' } }),
    L('limites', 'line', 'boundaries', { paint: { 'line-color': '#9b8fb3', 'line-width': 1.2, 'line-dasharray': [3, 2] } }),
    L('trilhas', 'line', 'roads', { minzoom: 13, filter: ['==', tipo, 'path'],
      paint: { 'line-color': '#a8987d', 'line-width': 1.2, 'line-dasharray': [2, 1.5] } }),
    L('vias-borda', 'line', 'roads', { filter: VIAS, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#c3baa8', 'line-width': larg(1.6) } }),
    L('vias', 'line', 'roads', { filter: VIAS, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['match', tipo, 'highway', '#f5c24f', 'major_road', '#fde39b', '#ffffff'], 'line-width': larg(0) } }),
    L('rios-nome', 'symbol', 'water', { minzoom: 12, filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'symbol-placement': 'line', 'text-field': nome, 'text-font': ['Noto Sans Regular'], 'text-size': 11 },
      paint: { 'text-color': '#4b7aa6', 'text-halo-color': '#ffffff', 'text-halo-width': 1.2 } }),
    L('vias-nome', 'symbol', 'roads', { minzoom: 13, filter: VIAS,
      layout: { 'symbol-placement': 'line', 'text-field': nome, 'text-font': ['Noto Sans Regular'], 'text-size': 11 },
      paint: { 'text-color': '#5a5145', 'text-halo-color': '#ffffff', 'text-halo-width': 1.3 } }),
    L('lugares', 'symbol', 'places', { filter: ['!=', tipo, 'country'],
      layout: { 'text-field': nome, 'text-font': ['Noto Sans Regular'],
        'text-size': ['match', tipo, 'locality', 15, 'region', 13, 11.5], 'text-max-width': 8 },
      paint: { 'text-color': '#2f2f2f', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 } }),
  ];
}
async function ativaMapaOffline(blob, chave) {
  const z = await abreZip(blob);
  const meta = JSON.parse((await z.texto('mapa.json')) || '{}');
  await ativaRuasRelevo(await z.blob('ruas.pmtiles'), await z.blob('relevo.pmtiles'), meta.areas, blob.size, chave);
}
// BASE OFFLINE: um arquivo só (base-offline_….zip) com todos os satélites, ruas e relevo
let baseOff = null; // {chave, mb, gerado}
async function ativaBase(blob, chave) {
  const z = await abreZip(blob);
  const m = JSON.parse((await z.texto('base.json')) || '{}');
  for (const s of m.satelites || []) {
    const b = await z.blob(s.arquivo);
    if (b) await ativaSatelite(b, null);
  }
  const ruas = await z.blob(m.ruas || 'ruas.pmtiles'), relevo = await z.blob(m.relevo || 'relevo.pmtiles');
  if (ruas && relevo) await ativaRuasRelevo(ruas, relevo, m.areas, ruas.size + relevo.size, null);
  baseOff = { chave, mb: blob.size / 1e6, gerado: (m.gerado || '').split('-').reverse().join('/'), geradoIso: m.gerado || '' };
  mostraSatelites();
}
// ------------------------------------------------------------ cota (altitude do terreno, em metros)
// Com internet: modelo de terreno da AWS no detalhe máximo (z15). Sem internet: o relevo da base offline
// (z12). Os dois vêm do SRTM (satélite da NASA, ~30 m): a cota é aproximada (erro típico de 5 a 10 m).
let relevoArq = null;
async function alturaDoTile(png, px, py) {
  const img = await createImageBitmap(png);
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const h = (x, y) => {
    x = Math.max(0, Math.min(c.width - 1, x)); y = Math.max(0, Math.min(c.height - 1, y));
    const i = (y * c.width + x) * 4;
    return d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
  };
  const x = px * c.width - 0.5, y = py * c.height - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  return h(x0, y0) * (1 - fx) * (1 - fy) + h(x0 + 1, y0) * fx * (1 - fy) + h(x0, y0 + 1) * (1 - fx) * fy + h(x0 + 1, y0 + 1) * fx * fy;
}
function tileDe(lon, lat, z) {
  const n = 2 ** z, la = lat * Math.PI / 180;
  const fx = (lon + 180) / 360 * n, fy = (1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n;
  return { x: Math.floor(fx), y: Math.floor(fy), px: fx - Math.floor(fx), py: fy - Math.floor(fy) };
}
async function cotaEm(lon, lat) {
  if (navigator.onLine) {
    try {
      const t = tileDe(lon, lat, 15);
      const ctl = new AbortController(), corte = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/15/${t.x}/${t.y}.png`, { signal: ctl.signal });
      clearTimeout(corte);
      if (r.ok) return { m: await alturaDoTile(await r.blob(), t.px, t.py), fonte: 'internet' };
    } catch { /* sem internet boa: tenta o offline */ }
  }
  if (relevoArq) {
    try {
      const t = tileDe(lon, lat, 12);
      const r = await relevoArq.getZxy(12, t.x, t.y);
      if (r?.data) return { m: await alturaDoTile(new Blob([r.data], { type: 'image/png' }), t.px, t.py), fonte: 'offline' };
    } catch { /* fora da área offline */ }
  }
  return null;
}
const cotaCalculando = new Set();
async function preencheCota(p) {
  if (p.cota != null || cotaCalculando.has(p.id)) return;
  cotaCalculando.add(p.id);
  const r = await cotaEm(p.lon, p.lat);
  cotaCalculando.delete(p.id);
  if (r && isFinite(r.m)) { p.cota = Math.round(r.m * 10) / 10; p.cotaFonte = r.fonte; salvaPontos(); }
  else p.cotaFalhou = true;
  // atualiza o balão se ele ainda estiver mostrando este ponto
  if ($('#balao').classList.contains('aberto') && balaoPontoId === p.id) abreBalaoPonto(p.id, false, false);
}

async function ativaRuasRelevo(ruas, relevo, areas, tamanho, chave) {
  if (!protocolo) {
    protocolo = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', protocolo.tile);
  }
  protocolo.add(new pmtiles.PMTiles(new FonteBlob(ruas, 'ruas')));
  relevoArq = new pmtiles.PMTiles(new FonteBlob(relevo, 'relevo'));
  protocolo.add(relevoArq);
  mapa.addSource('off-ruas', { type: 'vector', url: 'pmtiles://ruas', attribution: '© OpenStreetMap' });
  mapa.addSource('off-relevo', { type: 'raster-dem', url: 'pmtiles://relevo', encoding: 'terrarium', tileSize: 256 });
  // por cima dos satélites offline e por baixo da imagem da internet
  const antes = mapa.getLayer('base-img') ? 'base-img' : mapa.getStyle().layers.find((l) => /^(cat-|drone-|sel|pontos-|med-)/.test(l.id))?.id;
  for (const c of camadasRuas()) mapa.addLayer(c, antes);
  mapaOff = { chave, nome: (areas || []).join(', ') || 'área', mb: tamanho / 1e6 };
  visibilidadeOffline();
  mostraSatelites();
}

// ------------------------------------------------------------ estado
let pacote = null;          // pacote.json
let baloes = {};            // id -> {l: [[k, v, href]], t}
let zip = null;             // JSZip aberto
const nos = new Map();      // id -> {no, pai, cat}
const ligado = new Map();   // id da folha -> boolean
const caixa = (bbox, c) => { bbox[0] = Math.min(bbox[0], c[0]); bbox[1] = Math.min(bbox[1], c[1]); bbox[2] = Math.max(bbox[2], c[0]); bbox[3] = Math.max(bbox[3], c[1]); };
const limites = new Map();  // id -> bbox
const feicoesCat = {};      // cat -> features
const overlaysAtivos = new Map(); // id -> url do blob
const urlIcone = new Map();       // nome do ícone -> url do blob (para a lista de camadas)
let camadasClicaveis = [];

function percorreCoords(g, f) {
  const t = g.type, c = g.coordinates;
  if (t === 'Point') f(c);
  else if (t === 'MultiPoint' || t === 'LineString') c.forEach(f);
  else if (t === 'MultiLineString' || t === 'Polygon') c.forEach((a) => a.forEach(f));
  else if (t === 'MultiPolygon') c.forEach((p) => p.forEach((a) => a.forEach(f)));
}

function indexa(no, pai, cat) {
  nos.set(no.id, { no, pai, cat });
  if (no.t === 'f') {
    let n = 0;
    for (const f of no.c) n += indexa(f, no, cat);
    no.total = n;
    return n;
  }
  if (no.t === 'o') {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    no.c.forEach((c) => caixa(b, c));
    limites.set(no.id, b);
  }
  return 1;
}

function folhas(no, f) {
  if (no.t === 'f') no.c.forEach((c) => folhas(c, f));
  else f(no);
}
function defineSub(no, v) { folhas(no, (l) => ligado.set(l.id, v)); }
function estadoPasta(no) {
  let on = 0, tot = 0;
  folhas(no, (l) => { tot++; if (ligado.get(l.id)) on++; });
  return on === 0 ? '0' : on === tot ? '1' : 'p';
}
function caminhoDe(id) {
  const partes = [];
  let r = nos.get(id);
  while (r && r.pai) { partes.unshift(r.pai.n); r = nos.get(r.pai.id); }
  return partes.join(' › ');
}

// ------------------------------------------------------------ leitor de .zip por pedaços
// Lê só o índice do zip e devolve cada arquivo como um "pedaço" (Blob.slice) do arquivo salvo,
// sem carregar o pacote inteiro na memória (importante para o satélite de centenas de MB).
async function abreZip(blob) {
  const nFim = Math.min(blob.size, 65557);
  const fim = new DataView(await blob.slice(blob.size - nFim).arrayBuffer());
  let eocd = -1;
  for (let i = nFim - 22; i >= 0; i--) if (fim.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Este arquivo não é um .zip válido.');
  const total = fim.getUint16(eocd + 10, true);
  const tamIndice = fim.getUint32(eocd + 12, true);
  const posIndice = fim.getUint32(eocd + 16, true);
  const ind = new DataView(await blob.slice(posIndice, posIndice + tamIndice).arrayBuffer());
  const dec = new TextDecoder();
  const entradas = new Map();
  for (let k = 0, p = 0; k < total; k++) {
    const nl = ind.getUint16(p + 28, true), el = ind.getUint16(p + 30, true), cl = ind.getUint16(p + 32, true);
    entradas.set(dec.decode(new Uint8Array(ind.buffer, p + 46, nl)), {
      metodo: ind.getUint16(p + 10, true), tam: ind.getUint32(p + 20, true), pos: ind.getUint32(p + 42, true),
    });
    p += 46 + nl + el + cl;
  }
  async function pedaco(nome) {
    const e = entradas.get(nome);
    if (!e) return null;
    const cab = new DataView(await blob.slice(e.pos, e.pos + 30).arrayBuffer());
    const ini = e.pos + 30 + cab.getUint16(26, true) + cab.getUint16(28, true);
    const dados = blob.slice(ini, ini + e.tam);
    if (e.metodo === 0) return dados;
    if (e.metodo === 8) return new Response(dados.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    throw new Error('Formato de compressão não suportado.');
  }
  return {
    tem: (nome) => entradas.has(nome),
    blob: pedaco,
    texto: async (nome) => (await pedaco(nome))?.text(),
  };
}

// ------------------------------------------------------------ carregamento do pacote
async function carregaPacote(blob, origem) {
  aviso('Abrindo pacote…');
  zip = await abreZip(blob);
  pacote = JSON.parse(await zip.texto('pacote.json'));
  baloes = JSON.parse(await zip.texto('baloes.json'));
  if (zip.tem('satelite.pmtiles')) await ativaSatelite(await zip.blob('satelite.pmtiles'));
  nos.clear(); ligado.clear(); limites.clear();
  // ícones originais do Google Earth (ex.: cores de cada furo de sondagem)
  for (const nome of pacote.icones || []) {
    const blob = await zip.blob(`icones/${nome}.png`);
    if (!blob) continue;
    urlIcone.set(nome, URL.createObjectURL(blob));
    if (!mapa.hasImage(nome)) mapa.addImage(nome, await createImageBitmap(blob));
  }
  for (const cat of pacote.arvore) {
    indexa(cat, null, cat.cat);
    defineSub(cat, !!cat.on);
  }
  for (const cat of pacote.camadas) {
    const txt = await zip.texto(`camadas/${cat}.geojson`);
    const gj = txt ? JSON.parse(txt) : { features: [] };
    feicoesCat[cat] = gj.features;
    for (const f of gj.features) {
      const id = f.properties.id;
      propsPorId.set(id, f.properties);
      (geomPorId.get(id) || geomPorId.set(id, []).get(id)).push(f.geometry);
      const b =limites.get(id) || [Infinity, Infinity, -Infinity, -Infinity];
      percorreCoords(f.geometry, (c) => caixa(b, c));
      limites.set(id, b);
    }
  }
  montaCamadas();
  sobeCamadas();
  montaNoPontos();
  desenhaArvore();
  atualizaMapa();
  const data = (pacote.gerado || '').slice(0, 10).split('-').reverse().join('/');
  $('#info-pacote').textContent = `Pacote de ${data} · ${(blob.size / 1e6).toFixed(1)} MB${origem ? ' · ' + origem : ''}`;
  $('#vazio').hidden = true;
  enquadraLigados();
  aviso('');
}

async function importaArquivo(arquivo) {
  if (!arquivo) return;
  try {
    // arquivo de satélite (.pmtiles): começa com o texto "PMTiles"
    const inicio = new TextDecoder().decode(await arquivo.slice(0, 7).arrayBuffer());
    if (inicio === 'PMTiles') {
      aviso('Salvando satélite no aparelho…');
      // o mesmo satélite importado de novo substitui o anterior; áreas diferentes ficam todas
      const novo = await metaSatelite(arquivo);
      for (const k of await dbChaves()) {
        if (k !== 'satelite' && !String(k).startsWith('sat:')) continue;
        const velho = await dbLer(k);
        if (velho && (await metaSatelite(velho)).nome === novo.nome) await dbApagar(k);
      }
      await dbGravar('sat:' + Date.now(), arquivo);
      try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
      location.reload();
      return;
    }
    const teste = await abreZip(arquivo);
    if (teste.tem('base.json')) {
      // a base nova substitui tudo o que era offline antes (satélites e mapa avulsos)
      aviso('Salvando base offline no aparelho… (arquivo grande, pode levar 1 a 2 minutos)');
      for (const k of await dbChaves()) {
        if (k === 'satelite' || k === 'mapa' || k === 'base' || String(k).startsWith('sat:')) await dbApagar(k);
      }
      await dbGravar('base', arquivo);
      for (const k of await dbChaves()) if (String(k).startsWith('basep:')) await dbApagar(k);
      gravarPref('me-base-chaves', '[]'); gravarPref('me-versao-base', ''); gravarPref('me-base-off', '');
      try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
      location.reload();
      return;
    }
    if (teste.tem('mapa.json')) {
      aviso('Salvando mapa offline no aparelho…');
      await dbGravar('mapa', arquivo);
      try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
      location.reload();
      return;
    }
    if (!teste.tem('pacote.json')) throw new Error('Este .zip não é um pacote do monitor-earth.');
    aviso('Salvando pacote no aparelho…');
    await dbGravar('pacote', arquivo);
    gravarPref('me-versao-dados', '');
    try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
    location.reload();
  } catch (e) {
    aviso('Erro: ' + e.message, 5000);
  }
}

// ------------------------------------------------------------ camadas do mapa
const COR_CAT = { ANM: '#e53935', LAO: '#ffd400', TERRENOS: '#ffffff' };
function montaCamadas() {
  const POLIG = ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]];
  const LINHA = ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]];
  const PONTO = ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]];
  const grupos = { preench: [], contorno: [], pontos: [], rotulos: [] };
  camadasClicaveis = [];
  for (const cat of pacote.camadas) {
    const src = 'cat-' + cat;
    const cor = COR_CAT[cat];
    if (!mapa.getSource(src)) mapa.addSource(src, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.2 });
    grupos.preench.push({ id: src + '-toque', type: 'fill', source: src, filter: POLIG, paint: { 'fill-opacity': 0 } });
    if (cor) {
      // ANM, LAO e TERRENOS: polígonos só com a linha na cor da pasta (fundo transparente), pontos vazados
      grupos.contorno.push({ id: src + '-linha', type: 'line', source: src, filter: ['any', LINHA, POLIG],
        paint: { 'line-color': ['case', POLIG, cor, ['get', 'linha']], 'line-opacity': ['case', POLIG, 1, ['get', 'linhaOp']],
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.4, 15, 2.6] } });
      grupos.pontos.push({ id: src + '-ponto', type: 'circle', source: src, filter: PONTO,
        paint: { 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': cor,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 3, 14, 5.5, 18, 8],
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 9, 1.5, 15, 2.5] } });
      camadasClicaveis.push(src + '-ponto', src + '-linha', src + '-toque');
    } else {
      grupos.preench.push({ id: src + '-preench', type: 'fill', source: src, filter: ['all', POLIG, ['get', 'temPreench']],
        paint: { 'fill-color': ['get', 'preench'], 'fill-opacity': ['get', 'preenchOp'] } });
      grupos.contorno.push({ id: src + '-linha', type: 'line', source: src,
        filter: ['any', LINHA, ['all', POLIG, ['get', 'temContorno']]],
        paint: { 'line-color': ['get', 'linha'], 'line-opacity': ['get', 'linhaOp'],
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, ['*', ['get', 'espessura'], 0.7], 15, ['get', 'espessura']] } });
      grupos.pontos.push({ id: src + '-icone', type: 'symbol', source: src, filter: ['all', PONTO, ['has', 'ic']],
        layout: { 'icon-image': ['get', 'ic'], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
          'icon-size': ['interpolate', ['linear'], ['zoom'],
            9, ['*', 0.35, ['coalesce', ['get', 'tam'], 1]],
            14, ['*', 0.65, ['coalesce', ['get', 'tam'], 1]],
            18, ['*', 0.95, ['coalesce', ['get', 'tam'], 1]]] } });
      // SONDAGENS: ícone laranja do Google Earth = amarelo, roxo = vermelho (o empacotador converte sempre)
      grupos.pontos.push({ id: src + '-ponto', type: 'circle', source: src, filter: ['all', PONTO, ['!', ['has', 'ic']]],
        paint: { 'circle-color': ['get', 'ponto'], 'circle-stroke-color': '#ffffff',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 2.5, 14, 4.5, 18, 7],
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 15, 1.5] } });
      camadasClicaveis.push(src + '-icone', src + '-ponto', src + '-linha', src + '-toque');
    }
    grupos.rotulos.push({ id: src + '-rotulo', type: 'symbol', source: src, filter: PONTO, minzoom: 15,
      layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Regular'], 'text-size': 12,
        'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,.85)', 'text-halo-width': 1.4 } });
  }
  for (const g of ['preench', 'contorno', 'pontos', 'rotulos']) {
    for (const c of grupos[g]) if (!mapa.getLayer(c.id)) mapa.addLayer(c);
  }
  if (!mapa.getSource('sel')) {
    mapa.addSource('sel', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    mapa.addLayer({ id: 'sel-linha', type: 'line', source: 'sel', paint: { 'line-color': '#ffe14d', 'line-width': 3.5 } });
    mapa.addLayer({ id: 'sel-ponto', type: 'circle', source: 'sel', filter: ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]],
      paint: { 'circle-radius': 15, 'circle-color': 'rgba(255,225,77,.22)', 'circle-stroke-color': '#ffe14d', 'circle-stroke-width': 3.5 } });
  }
}

function primeiraCamadaVetor() {
  return mapa.getStyle().layers.find((l) => l.id.startsWith('cat-'))?.id;
}

let agendado = false;
function atualizaMapa() {
  if (agendado) return;
  agendado = true;
  requestAnimationFrame(() => {
    agendado = false;
    atualizaPontos();
    for (const cat of pacote?.camadas || []) {
      const feats = feicoesCat[cat].filter((f) => ligado.get(f.properties.id));
      mapa.getSource('cat-' + cat)?.setData({ type: 'FeatureCollection', features: feats });
    }
    sincronizaDrones();
  });
}

// Drones: as fotos são grandes (até 4096 px). Ligar todos de uma vez estoura a memória do iPhone
// e o app reinicia. Por isso só ficam carregados os drones ligados que estão na tela, no máximo
// MAX_DRONES (os mais perto do centro). Ao mover o mapa, troca sozinho.
const MAX_DRONES = 4;
let dronesDesejados = new Set();
let avisoDrones = '';
function escolheDrones() {
  const t = mapa.getBounds(), c = mapa.getCenter();
  const cand = [];
  for (const [id, r] of nos) {
    if (r.no.t !== 'o' || !ligado.get(id)) continue;
    const l = limites.get(id);
    if (!l || l[2] < t.getWest() || l[0] > t.getEast() || l[3] < t.getSouth() || l[1] > t.getNorth()) continue;
    cand.push({ id, d: Math.hypot((l[0] + l[2]) / 2 - c.lng, (l[1] + l[3]) / 2 - c.lat) });
  }
  cand.sort((a, b) => a.d - b.d);
  const txt = cand.length > MAX_DRONES
    ? `Mostrando ${MAX_DRONES} de ${cand.length} drones nesta área (os mais perto do centro). Aproxime para ver os outros.` : '';
  if (txt && txt !== avisoDrones) aviso(txt, 4000);
  avisoDrones = txt;
  return new Set(cand.slice(0, MAX_DRONES).map((x) => x.id));
}

async function sincronizaDrones() {
  if (!zip) return;
  dronesDesejados = escolheDrones();
  for (const [id, url] of [...overlaysAtivos]) {
    if (dronesDesejados.has(id)) continue;
    overlaysAtivos.delete(id);
    const fonte = 'drone-' + id;
    if (mapa.getLayer(fonte)) mapa.removeLayer(fonte);
    if (mapa.getSource(fonte)) mapa.removeSource(fonte);
    if (url) URL.revokeObjectURL(url);
  }
  for (const id of dronesDesejados) {
    if (overlaysAtivos.has(id)) continue;
    const r = nos.get(id);
    overlaysAtivos.set(id, null);
    const img = await zip.blob(r.no.img);
    const fonte = 'drone-' + id;
    if (mapa.getSource(fonte)) continue;
    if (!dronesDesejados.has(id) || !overlaysAtivos.has(id) || !img) { overlaysAtivos.delete(id); continue; }
    const url = URL.createObjectURL(new Blob([img], { type: 'image/webp' }));
    overlaysAtivos.set(id, url);
    mapa.addSource(fonte, { type: 'image', url, coordinates: r.no.c });
    mapa.addLayer({ id: fonte, type: 'raster', source: fonte, paint: { 'raster-fade-duration': 0 } }, primeiraCamadaVetor());
  }
}
mapa.on('moveend', () => { if (pacote) sincronizaDrones(); });

function enquadra(b, maxZoom = 17) {
  if (!b || !isFinite(b[0])) return;
  const pad = window.innerWidth < 760 ? { top: 70, bottom: window.innerHeight * 0.45, left: 30, right: 30 } : 80;
  mapa.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: pad, maxZoom, duration: 900 });
}
function enquadraLigados() {
  // abre na região dos TERRENOS e LAO (SC); a ANM tem processos longe, como Altamira (PA)
  const preferidas = new Set(['TERRENOS', 'LAO']);
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [id, on] of ligado) {
    if (!on || !preferidas.has(nos.get(id)?.cat)) continue;
    const l = limites.get(id);
    if (l && isFinite(l[0])) { caixa(b, [l[0], l[1]]); caixa(b, [l[2], l[3]]); }
  }
  if (isFinite(b[0])) mapa.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 40, duration: 0 });
}

// ------------------------------------------------------------ painel de camadas
const abertos = new Set();
const ICONES = {
  pasta: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  drone: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 16 5-5 4 4 3-3 6 6"/></svg>',
  linha: '<svg viewBox="0 0 24 24"><path d="M4 18 10 8l5 6 5-9"/></svg>',
  seta: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
  lapis: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>',
  compartilhar: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>',
  lixeira: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  pino: '<svg viewBox="0 0 24 24" style="color:#1e88e5"><path d="M12 22s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12Z" fill="#1e88e5" stroke="#fff" stroke-width="1.5"/><circle cx="12" cy="10" r="2.6" fill="#fff" stroke="none"/></svg>',
};

const propsPorId = new Map();
const geomPorId = new Map();
function corDe(id) { return propsPorId.get(id) || null; }

function iconeDe(no) {
  if (no.t === 'f') return ICONES.pasta;
  if (no.t === 'o') return ICONES.drone;
  const p = corDe(no.id);
  const cor = COR_CAT[nos.get(no.id)?.cat];
  if (nos.get(no.id)?.cat === 'PONTOS') return ICONES.pino;
  if (cor && no.g === 'ponto') return `<i style="background:transparent;border:2px solid ${cor}"></i>`;
  if (cor && no.g === 'area') return `<u style="border-color:${cor};background:transparent"></u>`;
  if (no.g === 'ponto' && p?.ic && urlIcone.has(p.ic)) return `<img src="${urlIcone.get(p.ic)}" alt="" style="width:18px;height:18px">`;
  if (no.g === 'ponto') return `<i style="background:${p?.ponto || '#ffd400'}"></i>`;
  if (no.g === 'linha') return ICONES.linha;
  return `<u style="border-color:${p?.linha || '#fff'};background:${p?.temPreench ? p.preench + '55' : 'transparent'}"></u>`;
}

function linhaNo(no, nivel) {
  const div = document.createElement('div');
  div.className = 'no nivel' + nivel;
  div.style.paddingLeft = nivel * 16 + 'px';
  div.dataset.id = no.id;
  const pasta = no.t === 'f';
  div.innerHTML =
    `<button class="seta ${pasta ? (abertos.has(no.id) ? 'aberta' : '') : 'vazia'}" aria-label="Abrir">${ICONES.seta}</button>` +
    `<button class="marca" data-e="${pasta ? estadoPasta(no) : ligado.get(no.id) ? '1' : '0'}" aria-label="Ligar/desligar"></button>` +
    `<span class="icone">${iconeDe(no)}</span>` +
    `<span class="nome"></span>` +
    (pasta ? `<span class="qtd">${no.total.toLocaleString('pt-BR')}</span>` : '') +
    (no.id === ID_PONTOS ? `<button class="lixeira-pasta" aria-label="Excluir pasta PONTOS" title="Excluir pasta PONTOS">${ICONES.lixeira}</button>` : '');
  div.querySelector('.nome').textContent = no.n;
  return div;
}

function desenhaArvore() {
  const raiz = $('#arvore');
  raiz.innerHTML = '';
  const add = (no, nivel) => {
    raiz.appendChild(linhaNo(no, nivel));
    if (no.t === 'f' && abertos.has(no.id)) {
      // pastas muito grandes: mostra os primeiros 400 itens (a busca encontra o resto)
      const lista = no.c.length > 400 ? no.c.slice(0, 400) : no.c;
      lista.forEach((c) => add(c, nivel + 1));
      if (no.c.length > 400) {
        const d = document.createElement('div');
        d.className = 'no';
        d.style.paddingLeft = (nivel + 1) * 16 + 38 + 'px';
        d.innerHTML = `<span class="qtd">+ ${no.c.length - 400} itens — use a busca</span>`;
        raiz.appendChild(d);
      }
    }
  };
  arvoreTotal().forEach((c) => add(c, 0));
}

function atualizaMarcas() {
  document.querySelectorAll('.no[data-id]').forEach((el) => {
    const r = nos.get(+el.dataset.id);
    if (!r) return;
    el.querySelector('.marca').dataset.e = r.no.t === 'f' ? estadoPasta(r.no) : ligado.get(r.no.id) ? '1' : '0';
  });
}

function alterna(id) {
  const r = nos.get(id);
  if (r.no.t === 'f') defineSub(r.no, estadoPasta(r.no) !== '1');
  else ligado.set(id, !ligado.get(id));
  atualizaMarcas();
  atualizaMapa();
}

function aoTocarArvore(ev) {
  const linha = ev.target.closest('.no[data-id]');
  if (!linha) return;
  const id = +linha.dataset.id;
  const r = nos.get(id);
  if (ev.target.closest('.lixeira-pasta')) return excluiPastaPontos();
  if (ev.target.closest('.marca')) return alterna(id);
  if (r.no.t === 'f') {
    if (ev.target.closest('.seta') || ev.target.closest('.nome') || ev.target.closest('.icone')) {
      abertos.has(id) ? abertos.delete(id) : abertos.add(id);
      desenhaArvore();
    }
    return;
  }
  // item: liga, voa até ele e abre o balão
  if (!ligado.get(id)) { ligado.set(id, true); atualizaMarcas(); atualizaMapa(); }
  vaiPara(id);
}

function vaiPara(id) {
  if (window.innerWidth < 760) fechaPainel();
  const r = nos.get(id);
  if (r.no.t === 'o') enquadra(limites.get(id));
  else abreBalao(id, true); // o balão leva o item para cima dele
}

// Leva o item para o meio da parte do mapa que continua visível: acima do balão (celular),
// ao lado dele (tela larga) ou acima do painel da régua. Não aproxima além do zoom atual,
// a não ser que "aproximar" (item escolhido na lista); se não couber, afasta.
function centraNaAreaLivre(feats, { aproximar = false, baixo = null } = {}) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const f of feats) percorreCoords(f.geometry, (c) => caixa(b, c));
  if (!isFinite(b[0])) return;
  const caixaMapa = mapa.getContainer();
  const W = caixaMapa.clientWidth, H = caixaMapa.clientHeight;
  const el = $('#balao');
  const largo = W >= 760 && baixo === null;
  const pad = {
    top: 70, left: 24,
    bottom: (largo ? 16 : baixo ?? el.offsetHeight) + 24 + tela.falta,
    right: largo ? el.offsetWidth + 40 : 70,
  };
  const livreW = Math.max(40, W - pad.left - pad.right), livreH = Math.max(40, H - pad.top - pad.bottom);
  let zoom = mapa.getZoom();
  if (b[0] !== b[2] || b[1] !== b[3]) {
    const cam = mapa.cameraForBounds([[b[0], b[1]], [b[2], b[3]]], { padding: pad, bearing: mapa.getBearing() });
    if (cam) zoom = aproximar ? Math.min(cam.zoom, 17) : Math.min(cam.zoom, zoom);
  } else if (aproximar) zoom = Math.max(zoom, 16);
  const M = maplibregl.MercatorCoordinate;
  const m0 = M.fromLngLat([b[0], b[1]]), m1 = M.fromLngLat([b[2], b[3]]);
  const centro = new M((m0.x + m1.x) / 2, (m0.y + m1.y) / 2).toLngLat();
  mapa.easeTo({ center: centro, zoom, duration: 600,
    offset: [pad.left + livreW / 2 - W / 2, pad.top + livreH / 2 - H / 2] });
}

// busca
const semAcento = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
let todasFolhas = [];
function busca(txt) {
  const res = $('#resultados'), arv = $('#arvore');
  const q = semAcento(txt.trim());
  if (q.length < 2) { res.hidden = true; arv.hidden = false; return; }
  if (!todasFolhas.length) for (const [, r] of nos) if (r.no.t !== 'f') todasFolhas.push({ id: r.no.id, k: semAcento(r.no.n) });
  const achados = [];
  for (const f of todasFolhas) { if (f.k.includes(q)) { achados.push(f.id); if (achados.length >= 80) break; } }
  res.innerHTML = achados.length ? '' : '<p style="color:var(--texto-2);padding:8px 12px">Nada encontrado.</p>';
  for (const id of achados) {
    const r = nos.get(id);
    const d = linhaNo(r.no, 0);
    d.classList.add('resultado');
    const nome = d.querySelector('.nome');
    nome.innerHTML = '<span class="caminho"></span><span class="t"></span>';
    nome.querySelector('.caminho').textContent = caminhoDe(id);
    nome.querySelector('.t').textContent = r.no.n;
    res.appendChild(d);
  }
  res.hidden = false; arv.hidden = true;
}

// ------------------------------------------------------------ balão
function abreBalao(id, aproximar = false) {
  if (id < 0) return abreBalaoPonto(id, aproximar);
  balaoPontoId = null;
  $('#balao-compartilhar').hidden = false;
  const r = nos.get(id);
  if (!r) return;
  $('#balao-titulo').textContent = r.no.n;
  $('#balao-caminho').textContent = caminhoDe(id);
  const corpo = $('#balao-corpo');
  corpo.innerHTML = '';
  const b = baloes[id] || {};
  const feats = (feicoesCat[r.cat] || []).filter((f) => f.properties.id === id);
  const pt = feats.find((f) => f.geometry.type === 'Point');
  if (pt) {
    const [lon, lat] = pt.geometry.coordinates;
    const c = document.createElement('div');
    c.className = 'coord';
    c.innerHTML = '<span></span><span></span>';
    c.firstChild.textContent = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
    c.lastChild.textContent = textoUTM(lon, lat);
    corpo.appendChild(c);
  }
  if (b.t) { const p = document.createElement('p'); p.textContent = b.t; corpo.appendChild(p); }
  if (b.l?.length) {
    const tab = document.createElement('table');
    for (const [k, v, href] of b.l) {
      const tr = tab.insertRow();
      tr.insertCell().textContent = k;
      const td = tr.insertCell();
      if (href) {
        const a = document.createElement('a');
        a.href = href; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = v || href;
        td.appendChild(a);
      } else td.textContent = v;
    }
    corpo.appendChild(tab);
  }
  if (!b.t && !b.l?.length) { const p = document.createElement('p'); p.textContent = 'Sem informações adicionais.'; corpo.appendChild(p); }
  mapa.getSource('sel')?.setData({ type: 'FeatureCollection', features: feats });
  $('#balao').classList.add('aberto');
  $('#balao').setAttribute('aria-hidden', 'false');
  centraNaAreaLivre(feats, { aproximar });
}
function fechaBalao() {
  balaoPontoId = null;
  $('#balao').classList.remove('aberto');
  $('#balao').setAttribute('aria-hidden', 'true');
  mapa.getSource('sel')?.setData({ type: 'FeatureCollection', features: [] });
}

function area(b) { return (b[2] - b[0]) * (b[3] - b[1]); }
mapa.on('click', (e) => {
  if (ferramenta === 'ponto') {
    const s = ima(e, 40);
    setFerramenta(null);
    if (s.tipo) aviso('Colado ' + s.tipo, 1800);
    return criaPonto(s.c);
  }
  if (ferramenta === 'regua') {
    if (Date.now() - fimDoArrasto < 500) return; // o toque que terminou um arrasto não conta como clique
    return cliqueRegua(e);
  }
  // toque fora do balão (ou do painel) só fecha; não abre outro item sem querer
  if ($('#balao').classList.contains('aberto')) return fechaBalao();
  if ($('#painel').classList.contains('aberto')) return fechaPainel();
  const ativos = [...camadasClicaveis, 'pontos-pino'].filter((l) => mapa.getLayer(l));
  const t = 12;
  const achados = mapa.queryRenderedFeatures([[e.point.x - t, e.point.y - t], [e.point.x + t, e.point.y + t]], { layers: ativos });
  if (!achados.length) return;
  // prioridade: meus pontos > ponto > linha > menor polígono
  const peso = (f) => (f.layer.id === 'pontos-pino' ? -1 : /-(ponto|icone)$/.test(f.layer.id) ? 0 : f.layer.id.endsWith('-linha') ? 1 : 2);
  achados.sort((a, b) => peso(a) - peso(b) || area(limites.get(a.properties.id) || [0, 0, 1, 1]) - area(limites.get(b.properties.id) || [0, 0, 1, 1]));
  abreBalao(achados[0].properties.id);
});

// ------------------------------------------------------------ geodésia (SIRGAS 2000 / GRS80, igual ao WGS84 na prática)
const ELIP = { a: 6378137, f: 1 / 298.257222101 };
const RAD = Math.PI / 180;
// distância e azimute entre dois pontos no elipsoide (Vincenty, precisão de milímetros)
function geoInv([L1, B1], [L2, B2]) {
  const { a, f } = ELIP, b = a * (1 - f);
  const L = (L2 - L1) * RAD;
  const U1 = Math.atan((1 - f) * Math.tan(B1 * RAD)), U2 = Math.atan((1 - f) * Math.tan(B2 * RAD));
  const sU1 = Math.sin(U1), cU1 = Math.cos(U1), sU2 = Math.sin(U2), cU2 = Math.cos(U2);
  let lam = L, lamP, it = 0, sS, cS, sig, sA, c2A, c2Sm;
  do {
    const sl = Math.sin(lam), cl = Math.cos(lam);
    sS = Math.sqrt((cU2 * sl) ** 2 + (cU1 * sU2 - sU1 * cU2 * cl) ** 2);
    if (sS === 0) return { s: 0, az: 0 };
    cS = sU1 * sU2 + cU1 * cU2 * cl;
    sig = Math.atan2(sS, cS);
    sA = cU1 * cU2 * sl / sS;
    c2A = 1 - sA * sA;
    c2Sm = c2A ? cS - 2 * sU1 * sU2 / c2A : 0;
    const C = f / 16 * c2A * (4 + f * (4 - 3 * c2A));
    lamP = lam;
    lam = L + (1 - C) * f * sA * (sig + C * sS * (c2Sm + C * cS * (-1 + 2 * c2Sm * c2Sm)));
  } while (Math.abs(lam - lamP) > 1e-12 && ++it < 200);
  const u2 = c2A * (a * a - b * b) / (b * b);
  const A = 1 + u2 / 16384 * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)));
  const B = u2 / 1024 * (256 + u2 * (-128 + u2 * (74 - 47 * u2)));
  const dS = B * sS * (c2Sm + B / 4 * (cS * (-1 + 2 * c2Sm * c2Sm) - B / 6 * c2Sm * (-3 + 4 * sS * sS) * (-3 + 4 * c2Sm * c2Sm)));
  const sl = Math.sin(lam), cl = Math.cos(lam);
  return { s: b * A * (sig - dS), az: Math.atan2(cU2 * sl, cU1 * sU2 - sU1 * cU2 * cl) / RAD };
}
// ponto a uma distância (m) e azimute (graus) de outro
function geoDir([L1, B1], azGraus, s) {
  const { a, f } = ELIP, b = a * (1 - f);
  const a1 = azGraus * RAD, sa1 = Math.sin(a1), ca1 = Math.cos(a1);
  const tU1 = (1 - f) * Math.tan(B1 * RAD), cU1 = 1 / Math.sqrt(1 + tU1 * tU1), sU1 = tU1 * cU1;
  const sig1 = Math.atan2(tU1, ca1);
  const sA = cU1 * sa1, c2A = 1 - sA * sA;
  const u2 = c2A * (a * a - b * b) / (b * b);
  const A = 1 + u2 / 16384 * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)));
  const B = u2 / 1024 * (256 + u2 * (-128 + u2 * (74 - 47 * u2)));
  let sig = s / (b * A), sigP, c2Sm, sS, cS, it = 0;
  do {
    c2Sm = Math.cos(2 * sig1 + sig); sS = Math.sin(sig); cS = Math.cos(sig);
    const dS = B * sS * (c2Sm + B / 4 * (cS * (-1 + 2 * c2Sm * c2Sm) - B / 6 * c2Sm * (-3 + 4 * sS * sS) * (-3 + 4 * c2Sm * c2Sm)));
    sigP = sig; sig = s / (b * A) + dS;
  } while (Math.abs(sig - sigP) > 1e-12 && ++it < 200);
  c2Sm = Math.cos(2 * sig1 + sig); sS = Math.sin(sig); cS = Math.cos(sig);
  const x = sU1 * sS - cU1 * cS * ca1;
  const B2 = Math.atan2(sU1 * cS + cU1 * sS * ca1, (1 - f) * Math.sqrt(sA * sA + x * x));
  const lam = Math.atan2(sS * sa1, cU1 * cS - sU1 * sS * ca1);
  const C = f / 16 * c2A * (4 + f * (4 - 3 * c2A));
  const L = lam - (1 - C) * f * sA * (sig + C * sS * (c2Sm + C * cS * (-1 + 2 * c2Sm * c2Sm)));
  return [L1 + L / RAD, B2 / RAD];
}
// lon/lat -> UTM (fuso calculado pelo ponto)
function paraUTM(lon, lat) {
  const zona = Math.floor((lon + 180) / 6) + 1;
  const { a, f } = ELIP, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const lon0 = (-183 + 6 * zona) * RAD, fi = lat * RAD;
  const N = a / Math.sqrt(1 - e2 * Math.sin(fi) ** 2), T = Math.tan(fi) ** 2, C = ep2 * Math.cos(fi) ** 2;
  const A = (lon * RAD - lon0) * Math.cos(fi);
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * fi - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * fi)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * fi) - (35 * e2 ** 3 / 3072) * Math.sin(6 * fi));
  const e = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
  let n = k0 * (M + N * Math.tan(fi) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24
    + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720));
  if (lat < 0) n += 10000000;
  return { e, n, zona, hemi: lat < 0 ? 'S' : 'N' };
}
function fmtN(v, d = 2) {
  const [i, f] = Math.abs(v).toFixed(d).split('.');
  return (v < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (f ? ',' + f : '');
}
const fmtM = (v) => fmtN(v) + ' m';
function gms(v, pos, neg) {
  const h = v < 0 ? neg : pos;
  let t = Math.round(Math.abs(v) * 360000) / 100; // centésimos de segundo
  const g = Math.floor(t / 3600); t -= g * 3600;
  const m = Math.floor(t / 60); const s = t - m * 60;
  return `${g}°${String(m).padStart(2, '0')}'${fmtN(s).padStart(5, '0')}" ${h}`;
}
function textoUTM(lon, lat) {
  const u = paraUTM(lon, lat);
  return `UTM ${u.zona}${u.hemi}  E ${fmtN(u.e)}  N ${fmtN(u.n)}`;
}

// ------------------------------------------------------------ PONTOS (marcados no próprio celular)
// Ficam só neste aparelho (não vão para o pacote nem para o PC). São os únicos itens que podem ser excluídos.
let pontos = [];
try { pontos = JSON.parse(lerPref('me-pontos', '[]')) || []; } catch { pontos = []; }
const ID_PONTOS = -1;
let noPontos = null;
function salvaPontos() { gravarPref('me-pontos', JSON.stringify(pontos)); }
function montaNoPontos() {
  for (const [id, r] of [...nos]) if (r.cat === 'PONTOS') nos.delete(id);
  noPontos = { t: 'f', id: ID_PONTOS, n: 'PONTOS', cat: 'PONTOS', c: pontos.map((p) => ({ t: 'p', id: p.id, n: p.n, g: 'ponto' })) };
  indexa(noPontos, null, 'PONTOS');
  for (const p of pontos) {
    limites.set(p.id, [p.lon, p.lat, p.lon, p.lat]);
    if (!ligado.has(p.id)) ligado.set(p.id, true);
  }
  todasFolhas = [];
}
function arvoreTotal() { return [...(pontos.length ? [noPontos] : []), ...(pacote?.arvore || [])]; }

function imagemPino() {
  // alfinete azul (diferente dos círculos das sondagens)
  const c = document.createElement('canvas');
  c.width = 52; c.height = 70;
  const g = c.getContext('2d');
  g.translate(26, 3);
  g.beginPath();
  g.moveTo(0, 64);
  g.bezierCurveTo(-6, 50, -22, 37, -22, 22);
  g.arc(0, 22, 22, Math.PI, 0);
  g.bezierCurveTo(22, 37, 6, 50, 0, 64);
  g.closePath();
  g.fillStyle = '#1e88e5'; g.fill();
  g.lineWidth = 4; g.strokeStyle = '#ffffff'; g.stroke();
  g.beginPath(); g.arc(0, 22, 8, 0, 2 * Math.PI); g.fillStyle = '#ffffff'; g.fill();
  return g.getImageData(0, 0, 52, 70);
}
function montaCamadasPontos() {
  if (!mapa.hasImage('pino')) mapa.addImage('pino', imagemPino(), { pixelRatio: 2 });
  mapa.addSource('pontos', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  mapa.addLayer({ id: 'pontos-pino', type: 'symbol', source: 'pontos',
    layout: { 'icon-image': 'pino', 'icon-anchor': 'bottom', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 9, 0.75, 15, 1] } });
  mapa.addLayer({ id: 'pontos-rotulo', type: 'symbol', source: 'pontos', minzoom: 11,
    layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Regular'], 'text-size': 13, 'text-anchor': 'top',
      'text-offset': [0, 0.3], 'text-optional': true },
    paint: { 'text-color': '#bfe3ff', 'text-halo-color': 'rgba(0,0,0,.9)', 'text-halo-width': 1.5 } });
}
function atualizaPontos() {
  mapa.getSource('pontos')?.setData({ type: 'FeatureCollection', features: pontos.filter((p) => ligado.get(p.id) !== false)
    .map((p) => ({ type: 'Feature', properties: { id: p.id, n: p.n }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })) });
}
// mantém pontos, seleção e medidas por cima de tudo
function sobeCamadas() {
  for (const id of ['sel-linha', 'sel-ponto', 'pontos-pino', 'pontos-rotulo', 'med-preench', 'med-linha', 'med-ponto', 'med-rotulo']) {
    if (mapa.getLayer(id)) mapa.moveLayer(id);
  }
}
function criaPonto(c) {
  const num = pontos.reduce((m, p) => Math.max(m, +(p.n.match(/\d+$/)?.[0] || 0)), 0) + 1;
  const p = { id: -Date.now(), n: 'Ponto ' + num, lon: +c[0].toFixed(8), lat: +c[1].toFixed(8), criado: new Date().toISOString() };
  pontos.push(p);
  salvaPontos();
  montaNoPontos();
  ligado.set(p.id, true);
  atualizaPontos();
  desenhaArvore();
  abreBalao(p.id);
}
function excluiPonto(id) {
  const p = pontos.find((x) => x.id === id);
  if (!p || !confirm(`Excluir "${p.n}"?\nIsso não pode ser desfeito.`)) return;
  pontos = pontos.filter((x) => x.id !== id);
  salvaPontos();
  ligado.delete(id);
  limites.delete(id);
  montaNoPontos();
  atualizaPontos();
  desenhaArvore();
  fechaBalao();
  aviso(`${p.n} excluído`, 2000);
}
function renomeiaPonto(id) {
  const p = pontos.find((x) => x.id === id);
  if (!p) return;
  const novo = (prompt('Novo nome do ponto:', p.n) || '').trim();
  if (!novo || novo === p.n) return;
  p.n = novo.slice(0, 80);
  salvaPontos();
  montaNoPontos();
  atualizaPontos();
  desenhaArvore();
  abreBalaoPonto(id);
}
function excluiPastaPontos() {
  if (!pontos.length || !confirm(`Excluir a pasta PONTOS com ${pontos.length === 1 ? '1 ponto' : pontos.length + ' pontos'}?\nIsso não pode ser desfeito.`)) return;
  for (const p of pontos) { ligado.delete(p.id); limites.delete(p.id); }
  pontos = [];
  salvaPontos();
  montaNoPontos();
  atualizaPontos();
  desenhaArvore();
  fechaBalao();
  aviso('Pasta PONTOS excluída', 2000);
}
function tabelaDe(linhas) {
  const tab = document.createElement('table');
  for (const [k, v] of linhas) {
    const tr = tab.insertRow();
    tr.insertCell().textContent = k;
    tr.insertCell().textContent = v;
  }
  return tab;
}
let balaoPontoId = null;
function abreBalaoPonto(id, aproximar = false, centrar = true) {
  const p = pontos.find((x) => x.id === id);
  if (!p) return;
  balaoPontoId = id;
  $('#balao-compartilhar').hidden = true; // o ponto já tem o botão Compartilhar embaixo
  const rolagem = centrar ? 0 : $('#balao-corpo').scrollTop;
  if (p.cota == null && !p.cotaFalhou) preencheCota(p);
  $('#balao-titulo').textContent = p.n;
  $('#balao-caminho').textContent = 'PONTOS';
  const corpo = $('#balao-corpo');
  corpo.innerHTML = '';
  const u = paraUTM(p.lon, p.lat);
  corpo.appendChild(tabelaDe([
    ['UTM E', fmtM(u.e)],
    ['UTM N', fmtM(u.n)],
    ['Fuso UTM', `${u.zona} ${u.hemi}`],
    ['Cota (aprox.)', p.cota != null ? `${fmtN(p.cota, 1)} m` : p.cotaFalhou ? 'sem dados do terreno aqui' : 'calculando…'],
    ['Latitude', gms(p.lat, 'N', 'S')],
    ['Longitude', gms(p.lon, 'L', 'O')],
    ['Lat, Lon (decimal)', `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`],
    ['Datum', 'SIRGAS 2000'],
    ['Criado em', new Date(p.criado).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })],
  ]));
  const acoes = document.createElement('div');
  acoes.className = 'acoes';
  acoes.innerHTML =
    `<button class="acao" data-a="ren">${ICONES.lapis}<span>Renomear</span></button>` +
    `<button class="acao" data-a="comp">${ICONES.compartilhar}<span>Compartilhar</span></button>` +
    `<button class="acao lixo" data-a="exc" aria-label="Excluir ponto" title="Excluir ponto">${ICONES.lixeira}</button>`;
  acoes.querySelector('[data-a=ren]').onclick = () => renomeiaPonto(id);
  acoes.querySelector('[data-a=comp]').onclick = () => compartilhaTela();
  acoes.querySelector('[data-a=exc]').onclick = () => excluiPonto(id);
  corpo.appendChild(acoes);
  const feats = [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } }];
  mapa.getSource('sel')?.setData({ type: 'FeatureCollection', features: feats });
  $('#balao').classList.add('aberto');
  $('#balao').setAttribute('aria-hidden', 'false');
  if (centrar) centraNaAreaLivre(feats, { aproximar });
  else $('#balao-corpo').scrollTop = rolagem;
}

// ------------------------------------------------------------ foto da tela (Compartilhar)
// Tira a foto do mapa (a parte visível acima do balão), põe embaixo o nome e as informações do
// item aberto e abre a lista de apps do aparelho (WhatsApp, e-mail, Fotos…). Tudo feito na hora
// do toque, porque o iPhone só abre o compartilhar logo depois de um toque.
function compartilhaTela() {
  try {
    const gl = mapa.getCanvas();
    const W = gl.clientWidth, H = gl.clientHeight, k = gl.width / W;
    const balao = $('#balao');
    const aberto = balao.classList.contains('aberto');
    const estreito = W < 760;
    const altMapa = Math.max(200, (aberto && estreito ? H - balao.offsetHeight : H) - tela.falta);
    const titulo = aberto ? $('#balao-titulo').textContent : 'monitor-earth';
    const caminho = aberto ? $('#balao-caminho').textContent : '';
    const linhas = [];
    if (aberto) {
      for (const tr of $('#balao-corpo').querySelectorAll('tr')) {
        const [a, b] = tr.cells;
        if (a && b && linhas.length < 9) linhas.push(`${a.textContent}: ${b.textContent}`);
      }
      const coord = $('#balao-corpo .coord');
      if (coord && !linhas.length) linhas.push(...[...coord.children].map((c) => c.textContent));
    }
    const c = mapa.getCenter();
    if (!linhas.length) linhas.push(`Centro: ${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}`, textoUTM(c.lng, c.lat));
    linhas.push('Foto em ' + new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }));
    const L = 20, pad = 16, altTexto = pad * 2 + 26 + (caminho ? 18 : 0) + linhas.length * L;
    const out = document.createElement('canvas');
    out.width = Math.round(W * k); out.height = Math.round((altMapa + altTexto) * k);
    const g = out.getContext('2d');
    g.scale(k, k);
    g.drawImage(gl, 0, 0, W * k, altMapa * k, 0, 0, W, altMapa);
    if (posGPS) { // bolinha azul (ela não faz parte da imagem do mapa)
      const q = mapa.project(posGPS);
      if (q.y < altMapa) {
        g.beginPath(); g.arc(q.x, q.y, 8, 0, 7); g.fillStyle = '#1da1f2'; g.fill();
        g.lineWidth = 3; g.strokeStyle = '#fff'; g.stroke();
      }
    }
    g.fillStyle = '#0f1720'; g.fillRect(0, altMapa, W, altTexto);
    let y = altMapa + pad;
    g.textBaseline = 'top';
    if (caminho) { g.fillStyle = '#3ddc97'; g.font = '600 12px -apple-system, Segoe UI, Roboto, sans-serif'; g.fillText(caminho, pad, y, W - 2 * pad); y += 18; }
    g.fillStyle = '#e8edf3'; g.font = '700 19px -apple-system, Segoe UI, Roboto, sans-serif'; g.fillText(titulo, pad, y, W - 2 * pad); y += 26;
    g.fillStyle = '#b8c4d0'; g.font = '13px -apple-system, Segoe UI, Roboto, sans-serif';
    for (const t of linhas) { g.fillText(t, pad, y, W - 2 * pad); y += L; }
    const url = out.toDataURL('image/jpeg', 0.9);
    const bin = atob(url.split(',')[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const nome = (titulo.replace(/[^\w\- .À-ú]/g, '').trim() || 'mapa') + '.jpg';
    const arq = new File([bytes], nome, { type: 'image/jpeg' });
    if (navigator.canShare && navigator.canShare({ files: [arq] })) {
      navigator.share({ files: [arq], title: titulo }).catch(() => { /* cancelado */ });
    } else {
      const a = document.createElement('a');
      a.href = url; a.download = nome; a.click();
      aviso('Foto salva', 2000);
    }
  } catch (err) {
    console.error(err);
    aviso('Não deu para tirar a foto: ' + err.message, 4000);
  }
}

// ------------------------------------------------------------ ferramentas: Ponto e Régua/Círculo
let ferramenta = null; // null | 'ponto' | 'regua'
function setFerramenta(f) {
  ferramenta = f;
  $('#btn-ponto').classList.toggle('ativo', f === 'ponto');
  $('#btn-regua').classList.toggle('ativo', f === 'regua');
  $('#regua').hidden = f !== 'regua';
  fechaBalao();
  fechaPainel();
  if (f === 'ponto') aviso('Toque no mapa onde quer marcar o ponto (perto da bolinha azul, ele gruda na sua localização)');
  else aviso('');
  if (f !== 'regua') limpaMedida();
  else atualizaRegua();
}

// "ímã": cola no ponto, vértice ou linha mais perto do toque (só do que está ligado no mapa)
function linhasDe(g) {
  const t = g.type, c = g.coordinates;
  if (t === 'Point') return [[c]];
  if (t === 'MultiPoint') return c.map((x) => [x]);
  if (t === 'LineString') return [c];
  if (t === 'MultiLineString' || t === 'Polygon') return c;
  if (t === 'MultiPolygon') return c.flat();
  return [];
}
function ima(e, raioGPS = 40) {
  const P = e.point, R = 24, RL = 16;
  if (posGPS) {
    const q = mapa.project(posGPS);
    if (Math.hypot(q.x - P.x, q.y - P.y) <= raioGPS) return { c: posGPS.slice(), tipo: 'na sua localização (GPS)' };
  }
  const camadas = [...camadasClicaveis, 'pontos-pino'].filter((l) => mapa.getLayer(l));
  const ids = new Set(mapa.queryRenderedFeatures([[P.x - R, P.y - R], [P.x + R, P.y + R]], { layers: camadas }).map((f) => f.properties.id));
  let vert = null, dv = R, lin = null, dl = RL;
  for (const id of ids) {
    const nome = nos.get(id)?.no.n || '';
    let geoms = geomPorId.get(id) || [];
    if (id < 0) { const p = pontos.find((x) => x.id === id); geoms = p ? [{ type: 'Point', coordinates: [p.lon, p.lat] }] : []; }
    for (const g of geoms) {
      const ehPonto = g.type.includes('Point');
      for (const linha of linhasDe(g)) {
        let ant = null;
        for (const c of linha) {
          const q = mapa.project(c);
          const d = Math.hypot(q.x - P.x, q.y - P.y);
          if (d < dv) { dv = d; vert = { c, tipo: (ehPonto ? 'no ponto ' : 'no vértice de ') + nome }; }
          if (ant && !ehPonto) {
            const dx = q.x - ant.q.x, dy = q.y - ant.q.y;
            const t = Math.max(0, Math.min(1, ((P.x - ant.q.x) * dx + (P.y - ant.q.y) * dy) / (dx * dx + dy * dy || 1)));
            const ds = Math.hypot(ant.q.x + t * dx - P.x, ant.q.y + t * dy - P.y);
            if (ds < dl) {
              dl = ds;
              const m = mapa.unproject([ant.q.x + t * dx, ant.q.y + t * dy]);
              lin = { c: [m.lng, m.lat], tipo: 'na linha de ' + nome };
            }
          }
          ant = { q, c };
        }
      }
    }
  }
  return vert || lin || { c: [e.lngLat.lng, e.lngLat.lat], tipo: null };
}

const med = { modo: 'dist', a: null, b: null, raio: null, manual: null };
function lerValor() {
  const t = $('#regua-valor').value.replace(/[^\d,]/g, '').replace(',', '.');
  const v = parseFloat(t);
  return v > 0 ? v : null;
}
function escreveValor(v) { $('#regua-valor').value = v ? fmtN(v) : ''; }
function limpaMedida() {
  med.a = med.b = med.raio = med.manual = null;
  escreveValor(null);
  desenhaMedida();
}
function cliqueRegua(e) {
  const s = ima(e);
  if (s.tipo) aviso('Colado ' + s.tipo, 1800);
  if (med.modo === 'dist') {
    if (!med.a || med.b) {
      med.a = s.c; med.b = null;
      if (!med.manual) escreveValor(null);
    } else if (med.manual) {
      med.b = geoDir(med.a, geoInv(med.a, s.c).az, med.manual);
    } else {
      med.b = s.c;
      escreveValor(geoInv(med.a, med.b).s);
    }
  } else {
    if (!med.a || med.raio) {
      med.a = s.c;
      med.raio = med.manual;
      if (!med.manual) escreveValor(null);
    } else {
      med.raio = geoInv(med.a, s.c).s;
      escreveValor(med.raio);
    }
  }
  atualizaRegua();
  centraMedida();
}
// ------- arrastar as pontas: depois de tocar, se o dedo continuar na tela dá para mover o ponto até o
// lugar exato (com ímã). Também dá para pegar depois uma ponta já marcada (ou a borda do círculo).
// Pontos colados na bolinha azul ficam gravados: se o GPS mudar depois, a medida não muda.
const arrasto = { alvo: null, ultimo: null };
let fimDoArrasto = 0;
function pertoPx(c, P, r = 28) { const q = mapa.project(c); return Math.hypot(q.x - P.x, q.y - P.y) <= r; }
function inicioArrasto(e) {
  if (ferramenta !== 'regua' || !med.a) return;
  if (e.originalEvent.touches && e.originalEvent.touches.length !== 1) return;
  const P = e.point;
  let alvo = null;
  if (med.modo === 'dist') {
    if (med.b && pertoPx(med.b, P)) alvo = 'b';
    else if (med.b && pertoPx(med.a, P)) alvo = 'a';
    else if (!med.b && !pertoPx(med.a, P, 12)) alvo = 'b'; // 2º toque: já cria e deixa arrastar
  } else if (med.raio) {
    const q = mapa.project(med.a), qb = mapa.project(geoDir(med.a, 90, med.raio));
    const rpx = Math.hypot(qb.x - q.x, qb.y - q.y), d = Math.hypot(P.x - q.x, P.y - q.y);
    if (d <= 24) alvo = 'a';
    else if (Math.abs(d - rpx) <= 24) alvo = 'raio';
  } else if (!pertoPx(med.a, P, 12)) alvo = 'raio'; // toque na borda: já cria e deixa arrastar
  if (!alvo) return;
  e.preventDefault();
  mapa.dragPan.disable();
  arrasto.alvo = alvo;
  arrasto.ultimo = null;
  moveArrasto(e);
}
function moveArrasto(e) {
  if (!arrasto.alvo) return;
  if (e.originalEvent.touches && e.originalEvent.touches.length !== 1) return;
  const s = ima(e);
  arrasto.ultimo = s;
  if (arrasto.alvo === 'b') {
    med.b = med.manual ? geoDir(med.a, geoInv(med.a, s.c).az, med.manual) : s.c;
    if (!med.manual) escreveValor(geoInv(med.a, med.b).s);
  } else if (arrasto.alvo === 'a') {
    med.a = s.c;
    if (med.modo === 'dist' && med.b) {
      if (med.manual) med.b = geoDir(med.a, geoInv(med.a, med.b).az, med.manual);
      else escreveValor(geoInv(med.a, med.b).s);
    }
  } else {
    med.raio = geoInv(med.a, s.c).s;
    med.manual = null;
    escreveValor(med.raio);
  }
  desenhaMedida();
}
function terminaArrasto() {
  if (!arrasto.alvo) return;
  arrasto.alvo = null;
  mapa.dragPan.enable();
  fimDoArrasto = Date.now();
  if (arrasto.ultimo?.tipo) aviso('Colado ' + arrasto.ultimo.tipo, 1600);
  atualizaRegua();
  centraMedida();
}
mapa.on('mousedown', inicioArrasto);
mapa.on('touchstart', inicioArrasto);
mapa.on('mousemove', moveArrasto);
mapa.on('touchmove', moveArrasto);
mapa.on('mouseup', terminaArrasto);
mapa.on('touchend', terminaArrasto);
mapa.on('touchcancel', terminaArrasto);

function centraMedida() {
  const pts = [];
  if (med.a) pts.push(med.a);
  if (med.modo === 'dist' && med.b) pts.push(med.b);
  if (med.modo === 'circ' && med.a && med.raio) for (const az of [0, 90, 180, 270]) pts.push(geoDir(med.a, az, med.raio));
  if (pts.length < 2) return;
  const baixo = $('#regua').offsetHeight + 34 + tela.falta;
  const H = mapa.getContainer().clientHeight, W = mapa.getContainer().clientWidth;
  const fora = pts.some((c) => { const q = mapa.project(c); return q.x < 20 || q.x > W - 70 || q.y < 70 || q.y > H - baixo - 20; });
  if (fora) centraNaAreaLivre([{ geometry: { type: 'MultiPoint', coordinates: pts } }], { baixo });
}
// 200000,5 vira 200.000,5 enquanto digita ("." digitado no fim vale como vírgula)
function mascaraValor() {
  const el = $('#regua-valor');
  let t = el.value;
  if (/\.$/.test(t) && !t.includes(',')) t = t.slice(0, -1) + ',';
  t = t.replace(/[^\d,]/g, '');
  const [i, ...r] = t.split(',');
  const inteiro = i.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const novo = r.length ? (inteiro || '0') + ',' + r.join('').slice(0, 2) : inteiro;
  if (novo !== el.value) { el.value = novo; el.setSelectionRange(novo.length, novo.length); }
}
function aoDigitar() {
  mascaraValor();
  const v = lerValor();
  med.manual = v;
  if (med.modo === 'dist' && med.a && med.b && v) med.b = geoDir(med.a, geoInv(med.a, med.b).az, v);
  if (med.modo === 'circ' && med.a) med.raio = v;
  atualizaRegua(false);
  centraMedida();
}
function atualizaRegua(dica = true) {
  const dist = med.modo === 'dist';
  $('#regua-rotulo').textContent = dist ? 'Distância (m)' : 'Raio (m)';
  document.querySelectorAll('#regua [data-modo]').forEach((b) => b.classList.toggle('ativo', b.dataset.modo === med.modo));
  let t;
  if (dist) {
    if (!med.a) t = 'Toque no 1º ponto (ele cola em pontos, vértices, linhas e na bolinha azul do GPS).';
    else if (!med.b) t = med.manual ? `Toque para indicar a direção dos ${fmtM(med.manual)}.` : 'Toque no 2º ponto (segure e arraste para acertar) ou digite a distância.';
    else t = 'Arraste as pontas para acertar. Toque em outro lugar para nova medida.';
  } else if (!med.a) t = 'Toque no centro do círculo (cola em pontos, vértices, linhas e na bolinha azul do GPS).';
  else if (!med.raio) t = 'Digite o raio ou toque na borda (segure e arraste para acertar).';
  else t = 'Arraste a borda ou o centro para acertar. Toque fora para novo centro.';
  if (dica) $('#regua-dica').textContent = t;
  else $('#regua-dica').textContent = t;
  desenhaMedida();
}
function desenhaMedida() {
  const F = [];
  const pt = (c, props = {}) => F.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: c } });
  if (med.a) pt(med.a);
  if (med.modo === 'dist' && med.a && med.b) {
    pt(med.b);
    F.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [med.a, med.b] } });
    const { s, az } = geoInv(med.a, med.b);
    pt(geoDir(med.a, az, s / 2), { rot: fmtM(s) });
  }
  if (med.modo === 'circ' && med.a && med.raio) {
    const anel = [];
    for (let i = 0; i <= 128; i++) anel.push(geoDir(med.a, (i * 360) / 128, med.raio));
    F.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [anel] } });
    pt(geoDir(med.a, 0, med.raio), { rot: 'raio ' + fmtM(med.raio) });
  }
  mapa.getSource('med')?.setData({ type: 'FeatureCollection', features: F });
}
function montaCamadasMedida() {
  mapa.addSource('med', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  mapa.addLayer({ id: 'med-preench', type: 'fill', source: 'med', filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': '#00e5ff', 'fill-opacity': 0.12 } });
  mapa.addLayer({ id: 'med-linha', type: 'line', source: 'med', filter: ['!=', ['geometry-type'], 'Point'],
    paint: { 'line-color': '#00e5ff', 'line-width': 2.5 } });
  mapa.addLayer({ id: 'med-ponto', type: 'circle', source: 'med', filter: ['all', ['==', ['geometry-type'], 'Point'], ['!', ['has', 'rot']]],
    paint: { 'circle-radius': 5, 'circle-color': '#ffffff', 'circle-stroke-color': '#00b8d4', 'circle-stroke-width': 2.5 } });
  mapa.addLayer({ id: 'med-rotulo', type: 'symbol', source: 'med', filter: ['has', 'rot'],
    layout: { 'text-field': ['get', 'rot'], 'text-font': ['Noto Sans Regular'], 'text-size': 15, 'text-allow-overlap': true,
      'text-ignore-placement': true, 'text-offset': [0, -0.9] },
    paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,.95)', 'text-halo-width': 2 } });
}

// ------------------------------------------------------------ interface
function abrePainel() { $('#painel').classList.add('aberto'); $('#painel').setAttribute('aria-hidden', 'false'); }
function fechaPainel() { $('#painel').classList.remove('aberto'); $('#painel').setAttribute('aria-hidden', 'true'); }
let timerAviso;
function aviso(txt, ms) {
  const el = $('#aviso');
  clearTimeout(timerAviso);
  el.textContent = txt;
  el.hidden = !txt;
  if (txt && ms) timerAviso = setTimeout(() => (el.hidden = true), ms);
}

$('#btn-camadas').onclick = () => ($('#painel').classList.contains('aberto') ? fechaPainel() : abrePainel());
document.querySelectorAll('[data-fecha]').forEach((b) => (b.onclick = () => (b.dataset.fecha === 'painel' ? fechaPainel() : fechaBalao())));
$('#arvore').addEventListener('click', aoTocarArvore);
$('#resultados').addEventListener('click', aoTocarArvore);
$('#busca').addEventListener('input', (e) => busca(e.target.value));
$('#arquivo').onchange = (e) => importaArquivo(e.target.files[0]);
$('#arquivo2').onchange = (e) => importaArquivo(e.target.files[0]);
$('#btn-base').onclick = () => {
  baseAtual = ORDEM_BASES[(ORDEM_BASES.indexOf(baseAtual) + 1) % ORDEM_BASES.length];
  gravarPref('me-base', baseAtual);
  aplicaBase();
  aviso(BASES[baseAtual].nome, 1200);
};
$('#btn-local').onclick = () => gps.trigger();
$('#balao-compartilhar').onclick = () => compartilhaTela();
$('#btn-info').onclick = () => { mostraNet(); mostraAtualizacao(); $('#janela-info').hidden = false; };
$('#fecha-info').onclick = () => ($('#janela-info').hidden = true);
$('#janela-info').onclick = (e) => { if (e.target.id === 'janela-info') e.currentTarget.hidden = true; };
$('#btn-norte').onclick = () => mapa.easeTo({ bearing: 0, pitch: 0, duration: 500 });
mapa.on('rotate', () => { $('#bussola').style.transform = `rotate(${-mapa.getBearing()}deg)`; });
$('#btn-ponto').onclick = () => setFerramenta(ferramenta === 'ponto' ? null : 'ponto');
$('#btn-regua').onclick = () => setFerramenta(ferramenta === 'regua' ? null : 'regua');
$('#regua-fechar').onclick = () => setFerramenta(null);
$('#regua-limpar').onclick = () => { limpaMedida(); atualizaRegua(); };
$('#regua-valor').addEventListener('input', aoDigitar);
document.querySelectorAll('#regua [data-modo]').forEach((b) => (b.onclick = () => {
  if (med.modo === b.dataset.modo) return;
  med.modo = b.dataset.modo;
  med.b = null; med.raio = null; med.manual = null; med.a = null;
  escreveValor(null);
  atualizaRegua();
}));

// arrastar o balão para baixo fecha
(() => {
  let y0 = null;
  const el = $('#balao');
  el.addEventListener('touchstart', (e) => { if (!el.querySelector('.corpo').scrollTop) y0 = e.touches[0].clientY; }, { passive: true });
  el.addEventListener('touchend', (e) => { if (y0 !== null && e.changedTouches[0].clientY - y0 > 70) fechaBalao(); y0 = null; });
})();

// ------------------------------------------------------------ faixa escura embaixo (iPhone)
// No app instalado na tela de início, o iPhone/iPad às vezes entrega uma janela mais baixa que a tela
// (falta exatamente a altura da barra de cima) e sobra uma faixa escura embaixo. Em vez de uma tabela
// de modelos, o app mede a tela do próprio aparelho e a janela que recebeu, e estica tudo o que falta.
// Assim vale para qualquer iPhone ou iPad, em pé ou deitado. Em tela dividida do iPad não mexe.
// O defeito do iPhone/iPad deixa faltando embaixo exatamente a altura da barra de cima (relógio).
// O app mede essa barra (safe-area-inset-top) e só usa esse valor — nunca estica mais do que isso.
const tela = { falta: 0, info: '' };
function medeCSS(prop) {
  const d = document.createElement('div');
  d.style.cssText = `position:fixed;left:0;top:0;width:1px;height:${prop};pointer-events:none;visibility:hidden`;
  document.body.appendChild(d);
  const v = d.getBoundingClientRect().height;
  d.remove();
  return v;
}
function ajustaAltura() {
  const app = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const sw = screen.width, sh = screen.height;
  const deitado = innerWidth > innerHeight;
  const largTela = deitado ? Math.max(sw, sh) : Math.min(sw, sh);
  const altTela = deitado ? Math.min(sw, sh) : Math.max(sw, sh);
  const fimFixo = medeCSS('100%');
  const altJanela = Math.round(Math.min(innerHeight, document.documentElement.clientHeight || innerHeight, fimFixo || innerHeight));
  const barraCima = window.__testeBarraCima ?? Math.round(medeCSS('env(safe-area-inset-top, 0px)'));
  const sobra = altTela - altJanela;
  let falta = 0;
  if (app && Math.abs(innerWidth - largTela) <= 2 && sobra > 8 && sobra <= 160) falta = sobra;
  tela.falta = falta;
  tela.info = `Tela ${largTela}×${altTela} · janela ${innerWidth}×${innerHeight}/${document.documentElement.clientHeight}/${Math.round(fimFixo)} · barra ${barraCima} · ajuste ${falta}px${app ? '' : ' (navegador)'}`;
  document.documentElement.style.setProperty('--falta', falta + 'px');
  // com o defeito, a área que o iPhone mostra já termina acima da barrinha de início: não precisa de folga extra
  document.documentElement.style.setProperty('--base', falta ? '8px' : 'env(safe-area-inset-bottom, 0px)');
  mapa.resize();
}
ajustaAltura();
addEventListener('resize', () => setTimeout(ajustaAltura, 50));
addEventListener('orientationchange', () => setTimeout(ajustaAltura, 300));

// ------------------------------------------------------------ início
mapa.on('load', async () => {
  aplicaBase();
  montaCamadasPontos();
  montaCamadasMedida();
  montaNoPontos();
  atualizaPontos();
  try {
    // satélite importado separado (.pmtiles); se o pacote também trouxer um, o do pacote vale
    const baseUrl = new URLSearchParams(location.search).get('base');
    let base = baseUrl ? await (await fetch(baseUrl)).blob() : await dbLer('base');
    let chaveBase = baseUrl ? null : 'base';
    if (!base && !baseUrl) { base = await baseDasPartes(); chaveBase = 'base-partes'; }
    if (base) await ativaBase(base, chaveBase);
    const satUrl = new URLSearchParams(location.search).get('satelite');
    if (satUrl) {
      // modo de teste no computador: ?satelite=a.pmtiles,b.pmtiles
      for (const u of satUrl.split(',')) await ativaSatelite(await (await fetch(u)).blob(), null);
    } else {
      for (const k of (await dbChaves()).sort()) {
        if (k !== 'satelite' && !String(k).startsWith('sat:')) continue;
        const sat = await dbLer(k);
        if (sat) await ativaSatelite(sat, k);
      }
    }
    const mapaUrl = new URLSearchParams(location.search).get('mapa');
    const mapaBlob = mapaUrl ? await (await fetch(mapaUrl)).blob() : await dbLer('mapa');
    if (mapaBlob) await ativaMapaOffline(mapaBlob, mapaUrl ? null : 'mapa');
    mostraSatelites();
    aplicaNet(false);
  } catch (e) {
    console.error(e);
    aviso('Erro ao abrir o satélite offline: ' + e.message, 6000);
  }
  try {
    const url = new URLSearchParams(location.search).get('pacote');
    let blob = null, origem = '';
    if (url) {
      // modo de teste no computador: ?pacote=caminho/do/pacote.zip
      aviso('Baixando pacote de teste…');
      blob = await (await fetch(url)).blob();
      origem = 'teste';
    } else {
      blob = await dbLer('pacote');
    }
    if (blob) await carregaPacote(blob, origem);
    else $('#vazio').hidden = false;
  } catch (e) {
    console.error(e);
    aviso('Erro ao abrir o pacote: ' + e.message, 6000);
    $('#vazio').hidden = false;
  }
  mostraAtualizacao();
  setTimeout(() => verificaAtualizacao(), 1500);
});

// ------------------------------------------------------------ atualização automática dos dados
// O empacotar.bat (no computador) envia o pacote para o repositório PRIVADO argiminas/monitor-earth-dados.
// Cada celular, com a "chave de leitura" colada uma vez, confere se há versão nova e baixa sozinho.
// A chave só lê esse repositório; fica guardada só neste aparelho.
const DADOS_TESTE = new URLSearchParams(location.search).get('dados'); // teste no PC: pasta com versao.json e pacote.zip
const DADOS_API = 'https://api.github.com/repos/argiminas/monitor-earth-dados/contents/';
const atu = { baixando: false, ultima: 0, status: '', statusBase: '', etapa: '', recarregar: false };
const chaveDados = () => lerPref('me-chave', '');
function versaoAtual() { return lerPref('me-versao-dados', '') || pacote?.gerado || ''; }
async function pedeDados(nome, ramo = 'main', sinal = null) {
  // Sem "cache: no-store": o Safari do iPhone acrescenta o cabeçalho Cache-Control, que o GitHub
  // recusa ("Load failed"). Para não pegar cópia velha, o endereço leva um número diferente (t=).
  const opc = sinal ? { signal: sinal } : {};
  let url;
  const t = 't=' + Date.now();
  if (DADOS_TESTE) url = DADOS_TESTE + (ramo === 'base' ? 'base/' : '') + nome + '?' + t;
  else {
    url = DADOS_API + nome + '?' + (ramo !== 'main' ? 'ref=' + ramo + '&' : '') + t;
    opc.headers = { Accept: 'application/vnd.github.raw', Authorization: 'Bearer ' + chaveDados() };
  }
  let r;
  try { r = await fetch(url, opc); } catch (e) { throw new Error(`${e.message} em ${nome}`); }
  if (r.status === 401 || r.status === 403) throw new Error('chave');
  if (r.status === 404) throw new Error(ramo === 'base' ? 'sem-base' : 'chave');
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r;
}
function statusAtu(txt) { atu.status = txt; mostraAtualizacao(); }
function statusBase(txt) { atu.statusBase = txt; mostraAtualizacao(); }
function dataBR(iso) {
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}
// baixa mostrando a porcentagem (feito/total contam o conjunto todo, para a base em partes)
async function baixaComProgresso(r, rotulo, feito, total, mostra) {
  const leitor = r.body?.getReader();
  if (!leitor) return r.blob();
  const partes = [];
  let recebido = 0, ultimo = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    partes.push(value);
    recebido += value.length;
    if (Date.now() - ultimo > 400) {
      ultimo = Date.now();
      const pct = total ? Math.min(99, Math.floor((feito + recebido) / total * 100)) : null;
      const txt = `${rotulo}… ${pct !== null ? pct + '%' : ((feito + recebido) / 1e6).toFixed(0) + ' MB'}` +
        (total > 100e6 ? ` (${((feito + recebido) / 1e6).toFixed(0)} de ${(total / 1e6).toFixed(0)} MB)` : '');
      mostra(txt);
      aviso(txt);
    }
  }
  return new Blob(partes, { type: 'application/zip' });
}
// ---- motor de download: partes pequenas (8 MB), 3 ao mesmo tempo, cada uma guardada assim que chega.
// Se uma parte travar (20 s sem receber nada) ou cair, só ELA é baixada de novo, sozinha, até 8 vezes.
const espera = ms => new Promise(r => setTimeout(r, ms));
async function baixaParte(nome, ramo, bytes, conta, parado) {
  for (let tentativa = 1; ; tentativa++) {
    const ctl = new AbortController();
    let vigia, recebido = 0;
    const rearma = () => { clearTimeout(vigia); vigia = setTimeout(() => ctl.abort(), 20000); };
    try {
      rearma();
      const r = await pedeDados(nome, ramo, ctl.signal);
      const leitor = r.body?.getReader();
      let blob;
      if (leitor) {
        const pedacos = [];
        for (;;) {
          const { done, value } = await leitor.read();
          if (done) break;
          pedacos.push(value); recebido += value.length; conta(value.length); rearma();
          if (parado()) { ctl.abort(); throw new Error('parado'); }
        }
        blob = new Blob(pedacos);
      } else { blob = await r.blob(); recebido = blob.size; conta(blob.size); }
      clearTimeout(vigia);
      if (blob.size !== bytes) throw new Error('parte incompleta');
      return blob;
    } catch (e) {
      clearTimeout(vigia);
      conta(-recebido);
      if (e.message === 'chave' || e.message === 'sem-base' || parado()) throw e;
      if (tentativa >= 8) throw new Error('internet instável');
      atu.oscilou = true;
      while (!navigator.onLine || document.hidden) await espera(2000); // espera a internet / o app voltar
      await espera(Math.min(20000, 1000 * 2 ** tentativa));
    }
  }
}
async function baixaPartes(lista, ramo, prefixo, total, rotulo, mostra) {
  const blobs = new Array(lista.length);
  let feito = 0, ultimo = 0, erro = null;
  for (let i = 0; i < lista.length; i++) {
    const b = await dbLer(prefixo + i);
    if (b && b.size === lista[i].bytes) { blobs[i] = b; feito += b.size; }
  }
  const conta = n => {
    feito += n;
    if (Date.now() - ultimo < 500) return;
    ultimo = Date.now();
    const pct = Math.min(99, Math.floor(feito / total * 100));
    const txt = `${rotulo}… ${pct}%` + (total > 100e6 ? ` (${(feito / 1e6).toFixed(0)} de ${(total / 1e6).toFixed(0)} MB)` : '') +
      (atu.oscilou ? ' · internet oscilou, continuando' : '');
    mostra(txt); aviso(txt);
  };
  let prox = 0;
  const trabalhador = async () => {
    while (!erro && prox < lista.length) {
      const i = prox++;
      if (blobs[i]) continue;
      try {
        const b = await baixaParte(lista[i].nome, ramo, lista[i].bytes, conta, () => !!erro);
        await dbGravar(prefixo + i, b);
        blobs[i] = (await dbLer(prefixo + i)) || b; // usa a cópia guardada (não ocupa a memória)
      } catch (e) { if (!erro) erro = e; }
    }
  };
  await Promise.all([trabalhador(), trabalhador(), trabalhador()]);
  if (erro) throw erro;
  return blobs;
}
// mantém a tela acesa enquanto baixa (com a tela apagada o iPhone corta o download)
async function telaAcesa(ligar) {
  try {
    if (ligar && !atu.trava && navigator.wakeLock) atu.trava = await navigator.wakeLock.request('screen');
    if (!ligar && atu.trava) { await atu.trava.release(); atu.trava = null; }
  } catch { /* não suportado: segue */ }
}
async function verificaAtualizacao(manual = false) {
  if (atu.baixando) return;
  if (!DADOS_TESTE && !chaveDados()) { if (manual) statusAtu('Cole a chave de leitura abaixo para ligar a atualização.'); return; }
  if (!navigator.onLine || (!manual && !atu.pendente && net.ruim)) { if (manual) statusAtu('Sem internet boa agora. Tenta de novo depois.'); return; }
  atu.ultima = Date.now();
  atu.baixando = true;
  atu.oscilou = false;
  clearTimeout(atu.retentar);
  let novo = false;
  try {
    novo = await atualizaPacote(manual);
    novo = (await atualizaBase(manual)) || novo;
  } catch (e) {
    console.error(e);
    if (e.message === 'chave') statusAtu('A chave não funcionou (errada, vencida ou sem acesso). Cole a chave de novo.');
    else {
      // não desiste: guarda o que já chegou e tenta de novo sozinho em 1 minuto (ou assim que o app voltar)
      atu.pendente = true;
      atu.retentar = setTimeout(() => verificaAtualizacao(), 60000);
      const msg = 'A internet falhou no meio. O que já baixou está guardado; continua sozinho em 1 minuto.';
      if (atu.etapa === 'base') statusBase(msg); else statusAtu(msg);
    }
    if (manual || e.message === 'chave') aviso(atu.etapa === 'base' ? atu.statusBase : atu.status, 5000);
    else aviso('');
  } finally {
    atu.baixando = false;
    telaAcesa(false);
  }
  if (!atu.retentar || novo) atu.pendente = false;
  if (novo) aplicaAtualizacao();
}
async function atualizaPacote(manual) {
  atu.etapa = 'pacote';
  if (manual) statusAtu('Verificando…');
  const v = await (await pedeDados('versao.json')).json();
  if (v.versao === versaoAtual()) { statusAtu(`Dados em dia (gerados em ${dataBR(v.versao)}).`); return false; }
  telaAcesa(true);
  let blob;
  const prefixo = 'pacp:' + v.versao + ':';
  if (v.partes?.length) {
    blob = new Blob(await baixaPartes(v.partes, 'main', prefixo, v.bytes, 'Baixando dados novos', statusAtu), { type: 'application/zip' });
  } else blob = await baixaComProgresso(await pedeDados('pacote.zip'), 'Baixando dados novos', 0, v.bytes || 0, statusAtu);
  if (v.bytes && blob.size !== v.bytes) throw new Error('download incompleto');
  const zip = await abreZip(blob);
  if (!zip.tem('pacote.json')) throw new Error('arquivo inválido');
  await dbGravar('pacote', blob);
  gravarPref('me-versao-dados', v.versao);
  for (const k of await dbChaves()) if (String(k).startsWith('pacp:')) await dbApagar(k);
  try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
  statusAtu(`Dados atualizados (gerados em ${dataBR(v.versao)}).`);
  return true;
}

// ---- base offline (satélite, ruas e relevo, ~570 MB): vem em partes de 90 MB, guardadas uma a uma.
// Se a internet cair no meio, na próxima vez continua da parte que faltou. Só troca a base antiga
// quando a nova chegou inteira.
const chavesBase = () => { try { return JSON.parse(lerPref('me-base-chaves', '[]')) || []; } catch { return []; } };
async function baseDasPartes() {
  const ks = chavesBase();
  if (!ks.length) return null;
  const partes = [];
  for (const k of ks) { const b = await dbLer(k); if (!b) return null; partes.push(b); }
  return new Blob(partes, { type: 'application/zip' });
}
async function apagaBaseLocal(manterVersao = null) {
  for (const k of await dbChaves()) {
    const t = String(k);
    if (t.startsWith('basep:') && !(manterVersao && t.startsWith('basep:' + manterVersao + ':'))) await dbApagar(k);
    if (k === 'base' || k === 'satelite' || k === 'mapa' || t.startsWith('sat:')) await dbApagar(k);
  }
}
async function atualizaBase(manual) {
  atu.etapa = 'base';
  if (lerPref('me-base-off', '') === '1' && !manual) return false; // a pessoa apagou a base de propósito
  let v;
  try { v = await (await pedeDados('versao.json', 'base')).json(); } catch (e) {
    if (e.message === 'sem-base') { statusBase('Base offline ainda não foi enviada pelo computador.'); return false; }
    throw e;
  }
  const instalada = lerPref('me-versao-base', '');
  // base importada à mão (pelo Drive) que é a mesma do servidor: não baixa de novo
  if (!instalada && baseOff?.geradoIso && baseOff.geradoIso === v.gerado && Math.abs(baseOff.mb * 1e6 - v.bytes) < 1e5) {
    gravarPref('me-versao-base', v.versao);
  }
  if (lerPref('me-versao-base', '') === v.versao) {
    statusBase(`Base offline em dia (${(v.bytes / 1e6).toFixed(0)} MB).`);
    return false;
  }
  gravarPref('me-base-off', '');
  // espaço: se não couber a nova junto com a antiga, apaga a antiga antes
  try {
    const est = await navigator.storage?.estimate?.();
    if (est && est.quota && est.quota - est.usage < v.bytes * 1.05) {
      statusBase('Pouco espaço: apagando a base antiga para caber a nova…');
      await apagaBaseLocal(v.versao);
      gravarPref('me-base-chaves', '[]'); gravarPref('me-versao-base', '');
    }
  } catch { /* sem estimativa: segue */ }
  const prefixo = 'basep:' + v.versao + ':';
  telaAcesa(true);
  const partes = await baixaPartes(v.partes, 'base', prefixo, v.bytes, 'Baixando base offline', statusBase);
  const chaves = v.partes.map((_, i) => prefixo + i);
  const blob = new Blob(partes, { type: 'application/zip' });
  if (!(await abreZip(blob)).tem('base.json')) throw new Error('base inválida');
  await apagaBaseLocal(v.versao); // tira a antiga (e restos de outras versões)
  gravarPref('me-base-chaves', JSON.stringify(chaves));
  gravarPref('me-versao-base', v.versao);
  try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
  statusBase(`Base offline atualizada (${(v.bytes / 1e6).toFixed(0)} MB).`);
  return true;
}
// troca os dados sem atrapalhar: se a pessoa estiver usando (balão, régua, painel), espera ela sair do app
function aplicaAtualizacao() {
  const ocupado = $('#balao').classList.contains('aberto') || ferramenta || $('#painel').classList.contains('aberto') || !$('#janela-info').hidden;
  if (!pacote || !ocupado || document.hidden) {
    aviso('Dados atualizados! Abrindo…', 1500);
    setTimeout(() => location.reload(), 1200);
  } else {
    atu.recarregar = true;
    aviso('Dados novos baixados. Eles aparecem quando você fechar e abrir o app.', 5000);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && atu.recarregar) location.reload();
  if (!document.hidden && (atu.pendente || Date.now() - atu.ultima > 10 * 60 * 1000)) setTimeout(() => verificaAtualizacao(), 1500);
});
addEventListener('online', () => setTimeout(() => verificaAtualizacao(), 3000));
setInterval(() => verificaAtualizacao(), 30 * 60 * 1000);
function mostraAtualizacao() {
  const tem = !!chaveDados() || !!DADOS_TESTE;
  $('#atu-com-chave').hidden = !tem;
  $('#atu-sem-chave').hidden = tem;
  $('#atu-status').textContent = atu.status || (tem ? `Ligada. Dados no aparelho: ${versaoAtual() ? dataBR(versaoAtual()) : 'nenhum'}.` : 'Desligada: falta colar a chave de leitura.');
  $('#atu-base').textContent = tem ? (atu.statusBase || (lerPref('me-versao-base', '') ? 'Base offline instalada.' : baseOff ? 'Base offline importada à mão.' : 'Base offline: ainda não baixada.')) : '';
}
$('#atu-salvar').onclick = () => {
  const k = $('#atu-chave').value.trim();
  if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(k)) { aviso('Essa chave não parece certa. Copie a chave inteira do GitHub.', 4000); return; }
  gravarPref('me-chave', k);
  $('#atu-chave').value = '';
  statusAtu('Chave salva. Verificando…');
  verificaAtualizacao(true);
};
$('#atu-trocar').onclick = () => { gravarPref('me-chave', ''); atu.status = ''; mostraAtualizacao(); $('#atu-chave').focus(); };
$('#atu-agora').onclick = () => verificaAtualizacao(true);
$('#vazio-chave').onclick = () => { $('#vazio').hidden = true; mostraNet(); $('#janela-info').hidden = false; $('#atu-chave').focus(); };

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* sem modo offline */ });
}
