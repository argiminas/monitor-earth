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
function lerPref(k, padrao) { try { return localStorage.getItem(k) ?? padrao; } catch { return padrao; } }
function gravarPref(k, v) { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } }

// ------------------------------------------------------------ mapa
const BASES = {
  satelite: {
    nome: 'Satélite',
    fontes: {
      'base-img': { type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Imagem © Esri, Maxar, Earthstar Geographics' },
      'base-rot': { type: 'raster', tileSize: 256, maxzoom: 19,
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
};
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
});
mapa.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
const gps = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true });
mapa.addControl(gps, 'bottom-right');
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
  const antes = camadas.find((l) => /^(cat-|drone-|sel)/.test(l.id))?.id;
  for (const [id, fonte] of Object.entries(b.fontes)) {
    mapa.addSource(id, fonte);
    mapa.addLayer({ id, type: 'raster', source: id }, antes);
  }
  if (mapa.getLayer('sat-off')) mapa.setLayoutProperty('sat-off', 'visibility', baseAtual === 'satelite' ? 'visible' : 'none');
}

// ------------------------------------------------------------ satélite offline (arquivo .pmtiles salvo no aparelho)
class FonteBlob {
  constructor(blob) { this.blob = blob; }
  getKey() { return 'satelite'; }
  async getBytes(offset, length) {
    return { data: await this.blob.slice(offset, offset + length).arrayBuffer() };
  }
}
let protocolo = null;
async function ativaSatelite(blob) {
  if (!protocolo) {
    protocolo = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', protocolo.tile);
  }
  const arq = new pmtiles.PMTiles(new FonteBlob(blob));
  protocolo.add(arq);
  const meta = await arq.getMetadata().catch(() => ({}));
  const cab = await arq.getHeader();
  if (mapa.getLayer('sat-off')) mapa.removeLayer('sat-off');
  if (mapa.getSource('sat-off')) mapa.removeSource('sat-off');
  mapa.addSource('sat-off', { type: 'raster', url: 'pmtiles://satelite', tileSize: 256 });
  const antes = mapa.getLayer('base-img') ? 'base-img' : mapa.getStyle().layers.find((l) => /^(cat-|drone-|sel)/.test(l.id))?.id;
  mapa.addLayer({ id: 'sat-off', type: 'raster', source: 'sat-off', paint: { 'raster-fade-duration': 0 } }, antes);
  if (baseAtual !== 'satelite') mapa.setLayoutProperty('sat-off', 'visibility', 'none');
  const lugares = (meta.municipios || []).join(', ') || 'área';
  $('#info-satelite').textContent = `Satélite offline: ${lugares} · ${(blob.size / 1e6).toFixed(0)} MB`;
  return cab;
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
      const b =limites.get(id) || [Infinity, Infinity, -Infinity, -Infinity];
      percorreCoords(f.geometry, (c) => caixa(b, c));
      limites.set(id, b);
    }
  }
  montaCamadas();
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
      await dbGravar('satelite', arquivo);
      try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
      location.reload();
      return;
    }
    const teste = await abreZip(arquivo);
    if (!teste.tem('pacote.json')) throw new Error('Este .zip não é um pacote do monitor-earth.');
    aviso('Salvando pacote no aparelho…');
    await dbGravar('pacote', arquivo);
    try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
    location.reload();
  } catch (e) {
    aviso('Erro: ' + e.message, 5000);
  }
}

// ------------------------------------------------------------ camadas do mapa
function montaCamadas() {
  const POLIG = ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]];
  const LINHA = ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]];
  const PONTO = ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]];
  const grupos = { preench: [], contorno: [], pontos: [], rotulos: [] };
  camadasClicaveis = [];
  for (const cat of pacote.camadas) {
    const src = 'cat-' + cat;
    if (!mapa.getSource(src)) mapa.addSource(src, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.2 });
    grupos.preench.push({ id: src + '-toque', type: 'fill', source: src, filter: POLIG, paint: { 'fill-opacity': 0 } });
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
    grupos.pontos.push({ id: src + '-ponto', type: 'circle', source: src, filter: ['all', PONTO, ['!', ['has', 'ic']]],
      paint: { 'circle-color': ['get', 'ponto'], 'circle-stroke-color': '#ffffff',
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 2.5, 14, 4.5, 18, 7],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 15, 1.5] } });
    grupos.rotulos.push({ id: src + '-rotulo', type: 'symbol', source: src, filter: PONTO, minzoom: 15,
      layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Regular'], 'text-size': 12,
        'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,.85)', 'text-halo-width': 1.4 } });
    camadasClicaveis.push(src + '-icone', src + '-ponto', src + '-linha', src + '-toque');
  }
  for (const g of ['preench', 'contorno', 'pontos', 'rotulos']) {
    for (const c of grupos[g]) if (!mapa.getLayer(c.id)) mapa.addLayer(c);
  }
  if (!mapa.getSource('sel')) {
    mapa.addSource('sel', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    mapa.addLayer({ id: 'sel-linha', type: 'line', source: 'sel', paint: { 'line-color': '#ffe14d', 'line-width': 3.5 } });
    mapa.addLayer({ id: 'sel-ponto', type: 'circle', source: 'sel', filter: ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]],
      paint: { 'circle-radius': 11, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#ffe14d', 'circle-stroke-width': 3 } });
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
    for (const cat of pacote.camadas) {
      const feats = feicoesCat[cat].filter((f) => ligado.get(f.properties.id));
      mapa.getSource('cat-' + cat)?.setData({ type: 'FeatureCollection', features: feats });
    }
    sincronizaDrones();
  });
}

async function sincronizaDrones() {
  for (const [id, r] of nos) {
    if (r.no.t !== 'o') continue;
    const on = !!ligado.get(id);
    const fonte = 'drone-' + id;
    if (on && !overlaysAtivos.has(id)) {
      overlaysAtivos.set(id, null);
      const img = await zip.blob(r.no.img);
      if (!img) continue;
      const url = URL.createObjectURL(new Blob([img], { type: 'image/webp' }));
      if (!ligado.get(id)) { URL.revokeObjectURL(url); overlaysAtivos.delete(id); continue; }
      overlaysAtivos.set(id, url);
      mapa.addSource(fonte, { type: 'image', url, coordinates: r.no.c });
      mapa.addLayer({ id: fonte, type: 'raster', source: fonte, paint: { 'raster-fade-duration': 0 } }, primeiraCamadaVetor());
    } else if (!on && overlaysAtivos.has(id)) {
      const url = overlaysAtivos.get(id);
      overlaysAtivos.delete(id);
      if (mapa.getLayer(fonte)) mapa.removeLayer(fonte);
      if (mapa.getSource(fonte)) mapa.removeSource(fonte);
      if (url) URL.revokeObjectURL(url);
    }
  }
}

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
};

const propsPorId = new Map();
function corDe(id) { return propsPorId.get(id) || null; }

function iconeDe(no) {
  if (no.t === 'f') return ICONES.pasta;
  if (no.t === 'o') return ICONES.drone;
  const p = corDe(no.id);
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
    (pasta ? `<span class="qtd">${no.total.toLocaleString('pt-BR')}</span>` : '');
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
  pacote.arvore.forEach((c) => add(c, 0));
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
  enquadra(limites.get(id));
  if (window.innerWidth < 760) fechaPainel();
  const r = nos.get(id);
  if (r.no.t !== 'o') abreBalao(id);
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
function abreBalao(id) {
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
    c.textContent = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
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
}
function fechaBalao() {
  $('#balao').classList.remove('aberto');
  $('#balao').setAttribute('aria-hidden', 'true');
  mapa.getSource('sel')?.setData({ type: 'FeatureCollection', features: [] });
}

function area(b) { return (b[2] - b[0]) * (b[3] - b[1]); }
mapa.on('click', (e) => {
  if (!pacote) return;
  const ativos = camadasClicaveis.filter((l) => mapa.getLayer(l));
  const t = 12;
  const achados = mapa.queryRenderedFeatures([[e.point.x - t, e.point.y - t], [e.point.x + t, e.point.y + t]], { layers: ativos });
  if (!achados.length) return fechaBalao();
  // prioridade: ponto > linha > menor polígono
  const peso = (f) => (/-(ponto|icone)$/.test(f.layer.id) ? 0 : f.layer.id.endsWith('-linha') ? 1 : 2);
  achados.sort((a, b) => peso(a) - peso(b) || area(limites.get(a.properties.id) || [0, 0, 1, 1]) - area(limites.get(b.properties.id) || [0, 0, 1, 1]));
  abreBalao(achados[0].properties.id);
});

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
  baseAtual = baseAtual === 'satelite' ? 'mapa' : 'satelite';
  gravarPref('me-base', baseAtual);
  aplicaBase();
  aviso(BASES[baseAtual].nome, 1200);
};
$('#btn-local').onclick = () => gps.trigger();

// arrastar o balão para baixo fecha
(() => {
  let y0 = null;
  const el = $('#balao');
  el.addEventListener('touchstart', (e) => { if (!el.querySelector('.corpo').scrollTop) y0 = e.touches[0].clientY; }, { passive: true });
  el.addEventListener('touchend', (e) => { if (y0 !== null && e.changedTouches[0].clientY - y0 > 70) fechaBalao(); y0 = null; });
})();

// ------------------------------------------------------------ início
mapa.on('load', async () => {
  aplicaBase();
  try {
    // satélite importado separado (.pmtiles); se o pacote também trouxer um, o do pacote vale
    const satUrl = new URLSearchParams(location.search).get('satelite');
    const sat = satUrl ? await (await fetch(satUrl)).blob() : await dbLer('satelite');
    if (sat) await ativaSatelite(sat);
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
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* sem modo offline */ });
}
