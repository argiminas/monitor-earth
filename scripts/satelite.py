"""
monitor-earth — satélite offline

Baixa a ortofoto do Governo de SC (SIGSC, levantamento 2012, ~1 m), recortada pelo
contorno dos municípios escolhidos, e gera UM arquivo para o iPhone:
    saida/satelite_<nomes>.pmtiles

Uso:  python satelite.py Urussanga
      python satelite.py Urussanga "Cocal do Sul" Criciuma

Grátis (serviço público do Estado, sem cadastro). Se a internet cair, rode de novo:
o que já foi baixado fica guardado em satelite_cache/ e não é baixado outra vez.
"""
import io
import json
import math
import sys
import time
import unicodedata
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

try:
    import shapefile  # pyshp
    from PIL import Image
    from pmtiles.tile import Compression, TileType, zxy_to_tileid
    from pmtiles.writer import Writer
except ImportError:
    sys.exit("Faltam bibliotecas. Rode:  python -m pip install --user pillow pyshp pmtiles")

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"
CACHE = PROJETO / "satelite_cache"

# Limites municipais (SIRGAS 2000 / UTM 22S). Só é lido, nunca alterado.
# Caminho relativo: pasta Argiminas > MAPAS > MAPOTECA (o projeto fica em Argiminas > AUTOMAÇÃO > monitor-earth…)
LIMITES = PROJETO.parents[1] / "MAPAS" / "MAPOTECA" / "limitesmunicipais_poligono_20261022_v1"

WMS = "https://sigsc.sc.gov.br/sigserver/SIGSC/wms"
CAMADA = "OrtoRGB-Landsat-2012"
ZOOM_MAX = 17          # ~1 m por pixel em SC
ZOOM_MIN = 10
BLOCO = 4              # pede 4x4 tiles (1024 px) por vez ao servidor
QUALIDADE = 78         # WebP
PARALELO = 3           # pedidos simultâneos (educado com o servidor do Estado)

R = 6378137.0
LADO = 2 * math.pi * R


def sem_acento(t):
    return unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode().upper().strip()


# ------------------------------------------------------------ UTM 22S -> lon/lat (GRS80)
def utm_para_lonlat(x, y, meridiano=-51.0):
    a, f, k0 = 6378137.0, 1 / 298.257222101, 0.9996
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    x -= 500000.0
    y -= 10000000.0
    m = y / k0
    mu = m / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256))
    e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    fi = (mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * math.sin(2 * mu)
          + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * math.sin(4 * mu)
          + (151 * e1 ** 3 / 96) * math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * math.sin(8 * mu))
    c1 = ep2 * math.cos(fi) ** 2
    t1 = math.tan(fi) ** 2
    n1 = a / math.sqrt(1 - e2 * math.sin(fi) ** 2)
    r1 = a * (1 - e2) / (1 - e2 * math.sin(fi) ** 2) ** 1.5
    d = x / (n1 * k0)
    lat = fi - (n1 * math.tan(fi) / r1) * (d ** 2 / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4 / 24
                                            + (61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6 / 720)
    lon = (d - (1 + 2 * t1 + c1) * d ** 3 / 6 + (5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5 / 120) / math.cos(fi)
    return meridiano + math.degrees(lon), math.degrees(lat)


def le_municipios(nomes):
    r = shapefile.Reader(str(LIMITES), encoding="utf-8")
    procurados = {sem_acento(n) for n in nomes}
    aneis, achados = [], []
    for s in r.iterShapeRecords():
        nome = str(s.record[0])
        if sem_acento(nome) not in procurados:
            continue
        achados.append(nome)
        pts = s.shape.points
        partes = list(s.shape.parts) + [len(pts)]
        for i in range(len(partes) - 1):
            aneis.append([utm_para_lonlat(x, y) for x, y in pts[partes[i]:partes[i + 1]]])
    faltando = procurados - {sem_acento(n) for n in achados}
    if faltando:
        sys.exit(f"Município(s) não encontrado(s) no shapefile: {', '.join(sorted(faltando))}")
    return achados, aneis


def dentro(lon, lat, aneis):
    d = False
    for anel in aneis:
        j = len(anel) - 1
        for i in range(len(anel)):
            xi, yi = anel[i]
            xj, yj = anel[j]
            if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
                d = not d
            j = i
    return d


# ------------------------------------------------------------ tiles
def lonlat_para_tile(lon, lat, z):
    n = 2 ** z
    x = (lon + 180) / 360 * n
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return x, y


def tile_para_lonlat(x, y, z):
    n = 2 ** z
    lon = x / n * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
    return lon, lat


def tiles_do_municipio(aneis, z):
    lons = [p[0] for a in aneis for p in a]
    lats = [p[1] for a in aneis for p in a]
    x0, y0 = lonlat_para_tile(min(lons), max(lats), z)
    x1, y1 = lonlat_para_tile(max(lons), min(lats), z)
    sel = set()
    for tx in range(int(x0), int(x1) + 1):
        for ty in range(int(y0), int(y1) + 1):
            for fx, fy in ((0.5, 0.5), (0, 0), (1, 0), (0, 1), (1, 1)):
                if dentro(*tile_para_lonlat(tx + fx, ty + fy, z), aneis):
                    sel.add((tx, ty))
                    break
    # tiles cortados pela divisa que não pegaram nenhum dos 5 pontos
    for anel in aneis:
        for lon, lat in anel[::5]:
            tx, ty = lonlat_para_tile(lon, lat, z)
            sel.add((int(tx), int(ty)))
    return sel


def baixa_bloco(bx, by):
    arq = CACHE / f"{ZOOM_MAX}_{bx}_{by}.jpg"
    if arq.exists() and arq.stat().st_size > 1000:
        return arq
    tam = LADO / 2 ** ZOOM_MAX
    minx = -LADO / 2 + bx * BLOCO * tam
    maxx = minx + BLOCO * tam
    maxy = LADO / 2 - by * BLOCO * tam
    miny = maxy - BLOCO * tam
    px = 256 * BLOCO
    url = (f"{WMS}?service=WMS&request=GetMap&version=1.1.1&layers={CAMADA}&styles=&srs=EPSG:3857"
           f"&bbox={minx},{miny},{maxx},{maxy}&width={px}&height={px}&format=image/jpeg")
    for tentativa in range(5):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "monitor-earth/1.0"})
            with urllib.request.urlopen(req, timeout=120) as r:
                dados = r.read()
                if not r.headers.get("Content-Type", "").startswith("image/"):
                    raise RuntimeError(dados[:200])
            arq.write_bytes(dados)
            return arq
        except Exception as e:  # noqa: BLE001
            espera = 5 * (tentativa + 1)
            print(f"   ! bloco {bx},{by}: {e} — tentando de novo em {espera}s", flush=True)
            time.sleep(espera)
    raise RuntimeError(f"Não consegui baixar o bloco {bx},{by}. Rode de novo mais tarde.")


def webp(im):
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=QUALIDADE, method=4)
    return buf.getvalue()


def main():
    nomes = sys.argv[1:] or ["Urussanga"]
    achados, aneis = le_municipios(nomes)
    print(f"Municípios: {', '.join(achados)}")
    CACHE.mkdir(exist_ok=True)
    SAIDA.mkdir(exist_ok=True)

    sel = tiles_do_municipio(aneis, ZOOM_MAX)
    blocos = sorted({(x // BLOCO, y // BLOCO) for x, y in sel})
    print(f"Zoom {ZOOM_MAX}: {len(sel)} tiles em {len(blocos)} pedidos ao servidor do Estado")

    feitos = 0
    inicio = time.time()
    with ThreadPoolExecutor(PARALELO) as ex:
        for _ in ex.map(lambda b: baixa_bloco(*b), blocos):
            feitos += 1
            if feitos % 10 == 0 or feitos == len(blocos):
                print(f"   baixados {feitos}/{len(blocos)} ({time.time() - inicio:.0f}s)", flush=True)

    # corta cada bloco em tiles 256 px
    tiles = {}
    for bx, by in blocos:
        im = Image.open(CACHE / f"{ZOOM_MAX}_{bx}_{by}.jpg").convert("RGB")
        for i in range(BLOCO):
            for j in range(BLOCO):
                tx, ty = bx * BLOCO + i, by * BLOCO + j
                if (tx, ty) in sel:
                    tiles[(ZOOM_MAX, tx, ty)] = im.crop((i * 256, j * 256, i * 256 + 256, j * 256 + 256))
    print(f"Montando zooms {ZOOM_MIN}–{ZOOM_MAX - 1}…", flush=True)
    # zooms menores: junta 4 tiles filhos e reduz
    atual = {(x, y): img for (z, x, y), img in tiles.items()}
    saida_tiles = {(ZOOM_MAX, x, y): webp(img) for (x, y), img in atual.items()}
    for z in range(ZOOM_MAX - 1, ZOOM_MIN - 1, -1):
        pais = {}
        for (x, y), img in atual.items():
            pais.setdefault((x // 2, y // 2), []).append((x % 2, y % 2, img))
        novo = {}
        for (px, py), filhos in pais.items():
            tela = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
            for dx, dy, img in filhos:
                tela.paste(img.convert("RGBA"), (dx * 256, dy * 256))
            novo[(px, py)] = tela.resize((256, 256), Image.LANCZOS)
            saida_tiles[(z, px, py)] = webp(novo[(px, py)])
        atual = novo

    lons = [p[0] for a in aneis for p in a]
    lats = [p[1] for a in aneis for p in a]
    nome_arq = "satelite_" + "_".join(sem_acento(n).lower().replace(" ", "-") for n in achados) + ".pmtiles"
    destino = SAIDA / nome_arq
    with open(destino, "wb") as f:
        w = Writer(f)
        for (z, x, y) in sorted(saida_tiles, key=lambda t: zxy_to_tileid(*t)):
            w.write_tile(zxy_to_tileid(z, x, y), saida_tiles[(z, x, y)])
        w.finalize(
            {
                "tile_type": TileType.WEBP,
                "tile_compression": Compression.NONE,
                "min_lon_e7": int(min(lons) * 1e7), "min_lat_e7": int(min(lats) * 1e7),
                "max_lon_e7": int(max(lons) * 1e7), "max_lat_e7": int(max(lats) * 1e7),
                "center_zoom": 13,
                "center_lon_e7": int((min(lons) + max(lons)) / 2 * 1e7),
                "center_lat_e7": int((min(lats) + max(lats)) / 2 * 1e7),
            },
            {
                "app": "monitor-earth",
                "tipo": "satelite",
                "municipios": achados,
                "fonte": "Ortofoto SDS/SC 2012 (SIGSC)",
                "gerado": time.strftime("%Y-%m-%d"),
            },
        )
    km2 = sum(1 for k in saida_tiles if k[0] == ZOOM_MAX) * (LADO / 2 ** ZOOM_MAX * math.cos(math.radians(sum(lats) / len(lats)))) ** 2 / 1e6
    print(f"\nArquivo: {destino}")
    print(f"Tamanho: {destino.stat().st_size / 1e6:.1f} MB  ({len(saida_tiles)} tiles, ~{km2:.0f} km² com 1 m)")


if __name__ == "__main__":
    main()
