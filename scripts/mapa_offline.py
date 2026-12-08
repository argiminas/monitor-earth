"""
monitor-earth — mapa de ruas e relevo offline

Gera UM arquivo para o iPhone com:
  - ruas, rios, nomes de lugares (OpenStreetMap, via Protomaps, grátis)
  - relevo sombreado (modelo de terreno público da AWS/Mapzen, grátis)
das mesmas áreas do satélite (cidades de SC escolhidas + Altamira):
    saida/mapa-offline_AAAA-MM-DD.zip

Uso:  python mapa_offline.py "Criciuma" "Urussanga" ...     (cidades de SC)
      O polígono de Altamira (851.332) vem do pacote mais novo em saida/.

Lê só os pedaços necessários dos arquivos públicos (não baixa o mundo inteiro).
Se a internet cair, rode de novo: o que já foi baixado fica em satelite_cache/.
"""
import json
import math
import sys
import time
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import satelite  # noqa: E402  (mesma pasta: limites municipais e seleção de tiles)
import satelite_cbers  # noqa: E402

from pmtiles.tile import Compression, TileType, deserialize_directory, deserialize_header, find_tile, zxy_to_tileid  # noqa: E402
from pmtiles.writer import Writer  # noqa: E402

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"
CACHE_RUAS = PROJETO / "satelite_cache" / "osm"
CACHE_RELEVO = PROJETO / "satelite_cache" / "relevo"
BUILDS = "https://build-metadata.protomaps.dev/builds.json"
RUAS_URL = "https://build.protomaps.com/{}"
RELEVO_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
RUAS_ZMAX = 15     # o Protomaps vai até 15; o app amplia acima disso
RELEVO_ZMAX = 12   # ~30 m (o próprio dado do terreno é dessa resolução)
DETALHE_ZMIN = 11  # do 11 para cima: só dentro dos municípios (com margem)
PARALELO = 8
ALTAMIRA = ("851.332", 5.0)


def baixa(url, ini=None, fim=None, tentativas=5):
    cab = {"User-Agent": "monitor-earth/1.0"}
    if ini is not None:
        cab["Range"] = f"bytes={ini}-{fim}"
    for t in range(tentativas):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=cab), timeout=120) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            erro = e
        except Exception as e:  # noqa: BLE001
            erro = e
        print(f"   ! {erro} — tentando de novo", flush=True)
        time.sleep(4 * (t + 1))
    raise RuntimeError("Falha de internet. Rode de novo mais tarde.")


class Remoto:
    """Lê tiles de um .pmtiles na internet por pedaços (com cache dos índices)."""

    def __init__(self, url):
        self.url = url
        self.cab = deserialize_header(baixa(url, 0, 126))
        self.dirs = {}

    def _dir(self, off, tam):
        if off not in self.dirs:
            # deserialize_directory já descompacta (gzip) o índice
            self.dirs[off] = deserialize_directory(baixa(self.url, off, off + tam - 1))
        return self.dirs[off]

    def tile(self, z, x, y):
        tid = zxy_to_tileid(z, x, y)
        off, tam = self.cab["root_offset"], self.cab["root_length"]
        for _ in range(4):
            r = find_tile(self._dir(off, tam), tid)
            if not r:
                return None
            if r.run_length == 0:
                off, tam = self.cab["leaf_directory_offset"] + r.offset, r.length
            else:
                ini = self.cab["tile_data_offset"] + r.offset
                return baixa(self.url, ini, ini + r.length - 1)
        return None


def caixa_tiles(caixa, z):
    x0, y1 = satelite_cbers.merc(caixa[0], caixa[1], z)
    x1, y0 = satelite_cbers.merc(caixa[2], caixa[3], z)
    return {(x, y) for x in range(int(x0), int(x1) + 1) for y in range(int(y0), int(y1) + 1)}


def com_margem(sel):
    return {(x + dx, y + dy) for x, y in sel for dx in (-1, 0, 1) for dy in (-1, 0, 1)}


def selecao(areas, zmax):
    """areas: lista de (anéis lon/lat). Até o zoom 10: retângulo; acima: o contorno + 1 tile de margem."""
    sel = {}
    for z in range(0, zmax + 1):
        s = set()
        for aneis in areas:
            pts = [p for a in aneis for p in a]
            cx = (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))
            if z < DETALHE_ZMIN:
                s |= caixa_tiles(cx, z)
            else:
                s |= com_margem(satelite.tiles_do_municipio(aneis, z))
        sel[z] = s
    return sel


def baixa_tudo(sel, pega, cache, ext, rotulo):
    cache.mkdir(parents=True, exist_ok=True)
    tarefas = [(z, x, y) for z, s in sel.items() for x, y in s]
    print(f"{rotulo}: {len(tarefas)} tiles", flush=True)
    resultado, feitos, ini = {}, 0, time.time()

    def um(t):
        z, x, y = t
        arq = cache / f"{z}_{x}_{y}.{ext}"
        if arq.exists():
            dados = arq.read_bytes()
        else:
            dados = pega(z, x, y) or b""
            arq.write_bytes(dados)
        return t, dados

    with ThreadPoolExecutor(PARALELO) as ex:
        for t, dados in ex.map(um, tarefas):
            if dados:
                resultado[t] = dados
            feitos += 1
            if feitos % 500 == 0 or feitos == len(tarefas):
                print(f"   {feitos}/{len(tarefas)} ({time.time() - ini:.0f}s)", flush=True)
    return resultado


def grava_pmtiles(destino, tiles, tipo, compressao, caixa, zmax, meta):
    with open(destino, "wb") as f:
        w = Writer(f)
        for (z, x, y) in sorted(tiles, key=lambda t: zxy_to_tileid(*t)):
            w.write_tile(zxy_to_tileid(z, x, y), tiles[(z, x, y)])
        w.finalize(
            {
                "tile_type": tipo, "tile_compression": compressao,
                "min_zoom": 0, "max_zoom": zmax,
                "min_lon_e7": int(caixa[0] * 1e7), "min_lat_e7": int(caixa[1] * 1e7),
                "max_lon_e7": int(caixa[2] * 1e7), "max_lat_e7": int(caixa[3] * 1e7),
                "center_zoom": 10,
                "center_lon_e7": int((caixa[0] + caixa[2]) / 2 * 1e7),
                "center_lat_e7": int((caixa[1] + caixa[3]) / 2 * 1e7),
            },
            meta,
        )


def main(nomes=None, pasta=None):
    """pasta: onde gravar ruas.pmtiles e relevo.pmtiles (usado pelo base_offline.py)."""
    nomes = nomes or sys.argv[1:] or ["Urussanga"]
    municipios = satelite.le_municipios(nomes)
    areas = [an for _, an in municipios]
    rotulos = [n for n, _ in municipios]

    # Altamira: polígono do processo + faixa (mesma área do satélite CBERS)
    try:
        nome, aneis = satelite_cbers.poligono_do_pacote(ALTAMIRA[0])
        pts = [p for a in aneis for p in a]
        lat0 = sum(p[1] for p in pts) / len(pts)
        m = ALTAMIRA[1] * 1000
        dx, dy = m / (111320 * math.cos(math.radians(lat0))), m / 110574
        x0, y0 = min(p[0] for p in pts) - dx, min(p[1] for p in pts) - dy
        x1, y1 = max(p[0] for p in pts) + dx, max(p[1] for p in pts) + dy
        areas.append([[(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]])
        rotulos.append("Altamira-PA (ANM 851.332)")
    except SystemExit as e:
        print(f"   (Altamira não incluída: {e})")

    todos = [p for an in areas for a in an for p in a]
    caixa = (min(p[0] for p in todos), min(p[1] for p in todos), max(p[0] for p in todos), max(p[1] for p in todos))
    print("Áreas: " + ", ".join(rotulos), flush=True)

    builds = json.loads(baixa(BUILDS))
    ultimo = builds[-1]["key"]
    print(f"OpenStreetMap (Protomaps {ultimo})", flush=True)
    osm = Remoto(RUAS_URL.format(ultimo))
    if osm.cab["tile_type"] != TileType.MVT:
        sys.exit("Formato inesperado do Protomaps.")
    ruas = baixa_tudo(selecao(areas, RUAS_ZMAX), osm.tile, CACHE_RUAS / ultimo.replace(".pmtiles", ""), "mvt", "Ruas")
    relevo = baixa_tudo(selecao(areas, RELEVO_ZMAX), lambda z, x, y: baixa(RELEVO_URL.format(z=z, x=x, y=y)),
                        CACHE_RELEVO, "png", "Relevo")

    SAIDA.mkdir(exist_ok=True)
    tmp_ruas, tmp_rel = SAIDA / "_ruas.pmtiles", SAIDA / "_relevo.pmtiles"
    if pasta:
        tmp_ruas, tmp_rel = Path(pasta) / "ruas.pmtiles", Path(pasta) / "relevo.pmtiles"
    grava_pmtiles(tmp_ruas, ruas, TileType.MVT, osm.cab["tile_compression"], caixa, RUAS_ZMAX,
                  {"app": "monitor-earth", "tipo": "ruas", "fonte": f"© OpenStreetMap (Protomaps {ultimo[:8]})"})
    grava_pmtiles(tmp_rel, relevo, TileType.PNG, Compression.NONE, caixa, RELEVO_ZMAX,
                  {"app": "monitor-earth", "tipo": "relevo", "encoding": "terrarium", "fonte": "Terreno: Mapzen/AWS (SRTM)"})

    if pasta:
        print(f"Ruas {tmp_ruas.stat().st_size / 1e6:.1f} MB, relevo {tmp_rel.stat().st_size / 1e6:.1f} MB")
        return rotulos
    destino = SAIDA / f"mapa-offline_{time.strftime('%Y-%m-%d')}.zip"
    with zipfile.ZipFile(destino, "w", zipfile.ZIP_STORED) as z:
        z.writestr("mapa.json", json.dumps({
            "app": "monitor-earth", "tipo": "mapa", "areas": rotulos, "gerado": time.strftime("%Y-%m-%d"),
            "fonte": "© OpenStreetMap · relevo Mapzen/AWS",
        }, ensure_ascii=False))
        z.write(tmp_ruas, "ruas.pmtiles")
        z.write(tmp_rel, "relevo.pmtiles")
    print(f"\nArquivo: {destino}")
    print(f"Tamanho: {destino.stat().st_size / 1e6:.1f} MB  (ruas {tmp_ruas.stat().st_size / 1e6:.1f} MB, "
          f"relevo {tmp_rel.stat().st_size / 1e6:.1f} MB)")
    tmp_ruas.unlink()
    tmp_rel.unlink()
    # só a versão nova fica (arquivo na saida e cache de ruas de datas antigas)
    for velho in SAIDA.glob("mapa-offline_*.zip"):
        if velho != destino:
            velho.unlink()
            print(f"Versão anterior apagada: {velho.name}")
    import shutil
    for pasta in CACHE_RUAS.glob("*"):
        if pasta.is_dir() and pasta.name != ultimo.replace(".pmtiles", ""):
            shutil.rmtree(pasta)


if __name__ == "__main__":
    main()
