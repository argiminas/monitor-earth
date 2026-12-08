"""
monitor-earth — satélite offline fora de SC (CBERS-4A, 2 m, INPE)

Recorta a imagem CBERS-4A (câmera WPM, 2 m, colorida) em volta de UM polígono do pacote
(ex.: o processo ANM 851.332/1981 em Altamira-PA) mais uma faixa ao redor, e gera:
    saida/satelite_<nome>.pmtiles

Uso:  python satelite_cbers.py                      (padrão: 851.332, faixa de 5 km)
      python satelite_cbers.py 851.332 5
      python satelite_cbers.py 851.332 5 <endereço .tif de outra cena do INPE>

Grátis e sem cadastro: lê só os pedaços necessários da cena no catálogo do INPE
(data.inpe.br/bdc). O polígono vem do pacote mais novo em saida/ (rode empacotar.bat antes).
Se a internet cair, rode de novo: o que já foi baixado fica em satelite_cache/cbers/.
"""
import io
import json
import math
import struct
import sys
import time
import urllib.request
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

try:
    import numpy as np
    from PIL import Image
    from pmtiles.tile import Compression, TileType, zxy_to_tileid
    from pmtiles.writer import Writer
except ImportError:
    sys.exit("Faltam bibliotecas. Rode:  python -m pip install --user pillow numpy pmtiles")

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"
CACHE = PROJETO / "satelite_cache" / "cbers"

# Cena escolhida: 31/08/2026, órbita 217/120, sem nuvens sobre a área (conferido nas miniaturas).
CENA = ("https://data.inpe.br/bdc/data/CB4A-WPM-PCA-FUSED/v001/217/120/2026/8/"
        "CBERS4A_WPM_PCA_RGB321_20260831_217_120.tif")
ZOOM_MAX = 16          # ~2,4 m por pixel (a imagem tem 2 m)
ZOOM_MIN = 10
QUALIDADE = 80
PARALELO = 4
R = 6378137.0
LADO = 2 * math.pi * R


# ------------------------------------------------------------ leitura remota da cena (COG)
def baixa(url, ini, fim, tentativas=5):
    for t in range(tentativas):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={ini}-{fim}", "User-Agent": "monitor-earth/1.0"})
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            print(f"   ! {e} — tentando de novo", flush=True)
            time.sleep(5 * (t + 1))
    raise RuntimeError("Não consegui baixar do INPE. Rode de novo mais tarde.")


class Cena:
    """GeoTIFF na nuvem (BigTIFF, blocos 512x512, deflate, RGB 8 bits, UTM)."""

    def __init__(self, url):
        self.url = url
        cab = baixa(url, 0, 262143)
        if cab[:4] != b"II+\x00":
            raise RuntimeError("Formato da cena não reconhecido (esperado BigTIFF).")
        off = struct.unpack("<Q", cab[8:16])[0]
        n = struct.unpack("<Q", cab[off:off + 8])[0]
        tam = {1: 1, 2: 1, 3: 2, 4: 4, 12: 8, 16: 8}
        fmt = {1: "B", 3: "H", 4: "I", 12: "d", 16: "Q"}
        tags = {}
        for i in range(n):
            e = cab[off + 8 + i * 20: off + 28 + i * 20]
            t, typ, cnt = struct.unpack("<HHQ", e[:12])
            nb = tam.get(typ, 1) * cnt
            raw = e[12:12 + nb] if nb <= 8 else None
            if raw is None:
                p = struct.unpack("<Q", e[12:20])[0]
                raw = cab[p:p + nb] if p + nb <= len(cab) else baixa(url, p, p + nb - 1)
            tags[t] = raw if typ == 2 else struct.unpack("<" + fmt[typ] * cnt, raw)
        self.largura, self.altura = tags[256][0], tags[257][0]
        self.bloco = tags[322][0]
        if tags[259][0] != 8 or tags[277][0] != 3 or tags[284][0] != 1:
            raise RuntimeError("Cena com compressão/bandas inesperadas.")
        self.pred = tags.get(317, (1,))[0]
        self.pos, self.tams = tags[324], tags[325]
        self.px = tags[33550][0]
        self.x0, self.y0 = tags[33922][3], tags[33922][4]
        geo = tags[34735]
        chaves = {geo[i]: geo[i + 3] for i in range(4, len(geo), 4)}
        epsg = chaves.get(3072)
        if not epsg or not (32701 <= epsg <= 32760 or 32601 <= epsg <= 32660):
            raise RuntimeError(f"Projeção inesperada (EPSG {epsg}).")
        self.zona, self.sul = epsg % 100, epsg >= 32700
        self.blocos_x = math.ceil(self.largura / self.bloco)
        CACHE.mkdir(parents=True, exist_ok=True)
        self.nome = url.rsplit("/", 1)[-1].replace(".tif", "")

    def le_bloco(self, bx, by):
        arq = CACHE / f"{self.nome}_{bx}_{by}.bin"
        if arq.exists():
            dados = arq.read_bytes()
        else:
            k = by * self.blocos_x + bx
            dados = baixa(self.url, self.pos[k], self.pos[k] + self.tams[k] - 1) if self.tams[k] else b""
            arq.write_bytes(dados)
        if not dados:
            return np.zeros((self.bloco, self.bloco, 3), np.uint8)
        a = np.frombuffer(zlib.decompress(dados), np.uint8).reshape(self.bloco, self.bloco, 3)
        if self.pred == 2:
            a = np.cumsum(a, axis=1, dtype=np.uint8)
        return a


# ------------------------------------------------------------ lon/lat -> UTM (WGS84), vetorizado
def lonlat_para_utm(lon, lat, zona, sul):
    a, f, k0 = 6378137.0, 1 / 298.257223563, 0.9996
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    lon0 = math.radians(-183 + 6 * zona)
    fi, la = np.radians(lat), np.radians(lon)
    N = a / np.sqrt(1 - e2 * np.sin(fi) ** 2)
    T = np.tan(fi) ** 2
    C = ep2 * np.cos(fi) ** 2
    A = (la - lon0) * np.cos(fi)
    M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * fi
             - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * np.sin(2 * fi)
             + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * np.sin(4 * fi)
             - (35 * e2 ** 3 / 3072) * np.sin(6 * fi))
    x = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000
    y = k0 * (M + N * np.tan(fi) * (A ** 2 / 2 + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24
                                     + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720))
    return x, (y + 10000000 if sul else y)


# ------------------------------------------------------------ polígono do pacote
def poligono_do_pacote(trecho):
    pacotes = sorted(SAIDA.glob("monitor-earth_*.zip"))
    if not pacotes:
        sys.exit("Nenhum pacote em saida/. Rode empacotar.bat antes.")
    with zipfile.ZipFile(pacotes[-1]) as z:
        meta = json.loads(z.read("pacote.json"))
        for cat in meta["camadas"]:
            gj = json.loads(z.read(f"camadas/{cat}.geojson"))
            for f in gj["features"]:
                if trecho in f["properties"]["n"] and f["geometry"]["type"] in ("Polygon", "MultiPolygon"):
                    g = f["geometry"]
                    aneis = g["coordinates"] if g["type"] == "Polygon" else [a for p in g["coordinates"] for a in p]
                    return f["properties"]["n"], aneis
    sys.exit(f"Polígono com '{trecho}' não encontrado no pacote {pacotes[-1].name}.")


def dist_poligono(x, y, aneis_m):
    """Distância (m) do ponto ao polígono; 0 se estiver dentro."""
    dentro, dmin = False, float("inf")
    for anel in aneis_m:
        j = len(anel) - 1
        for i in range(len(anel)):
            (xi, yi), (xj, yj) = anel[i], anel[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                dentro = not dentro
            dx, dy = xj - xi, yj - yi
            t = max(0, min(1, ((x - xi) * dx + (y - yi) * dy) / (dx * dx + dy * dy or 1)))
            dmin = min(dmin, math.hypot(x - xi - t * dx, y - yi - t * dy))
            j = i
    return 0 if dentro else dmin


def merc(lon, lat, z):
    n = 2 ** z
    x = (lon + 180) / 360 * n
    y = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n
    return x, y


def tile_lonlat(z, x, y):
    n = 2 ** z
    lon = x / n * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
    return lon, lat


def webp(im):
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=QUALIDADE, method=4)
    return buf.getvalue()


def main(trecho=None, faixa_km=None, url=None, destino=None):
    """destino: caminho do .pmtiles (usado pelo base_offline.py); sem ele, grava em saida/."""
    arg = sys.argv if __name__ == "__main__" else []  # chamado por outro programa: não lê a linha de comando
    trecho = trecho or (arg[1] if len(arg) > 1 else "851.332")
    faixa_km = faixa_km or (float(arg[2].replace(",", ".")) if len(arg) > 2 else 5.0)
    url = url or (arg[3] if len(arg) > 3 else CENA)
    nome, aneis = poligono_do_pacote(trecho)
    print(f"Polígono: {nome}  ·  faixa de {faixa_km:g} km", flush=True)

    # coordenadas locais em metros para a faixa
    lat0 = sum(p[1] for a in aneis for p in a) / sum(len(a) for a in aneis)
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110574
    aneis_m = [[(p[0] * kx, p[1] * ky) for p in a] for a in aneis]
    lons = [p[0] for a in aneis for p in a]
    lats = [p[1] for a in aneis for p in a]
    m = faixa_km * 1000 * 1.05
    caixa = (min(lons) - m / kx, min(lats) - m / ky, max(lons) + m / kx, max(lats) + m / ky)

    # tiles do zoom máximo cujo centro está a até "faixa" do polígono
    x0, y1 = merc(caixa[0], caixa[1], ZOOM_MAX)
    x1, y0 = merc(caixa[2], caixa[3], ZOOM_MAX)
    meio_tile = LADO / 2 ** ZOOM_MAX * math.cos(math.radians(lat0)) * 0.71
    sel = []
    for tx in range(int(x0), int(x1) + 1):
        for ty in range(int(y0), int(y1) + 1):
            lo, la = tile_lonlat(ZOOM_MAX, tx + 0.5, ty + 0.5)
            if dist_poligono(lo * kx, la * ky, aneis_m) <= faixa_km * 1000 + meio_tile:
                sel.append((tx, ty))
    print(f"Zoom {ZOOM_MAX}: {len(sel)} tiles (~{len(sel) * (meio_tile / 0.71 * 2 / 2) ** 2 / 1e6:.0f} km²)", flush=True)

    cena = Cena(url)
    print(f"Cena: {cena.nome}  ({cena.largura}x{cena.altura} px, {cena.px:g} m, UTM {cena.zona}{'S' if cena.sul else 'N'})", flush=True)

    # coordenadas de cada pixel de saída na cena
    def pixels_da_cena(tx, ty):
        u = (np.arange(256) + 0.5) / 256
        xs, ys = np.meshgrid(tx + u, ty + u)
        n = 2 ** ZOOM_MAX
        lon = xs / n * 360 - 180
        lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * ys / n))))
        e, nn = lonlat_para_utm(lon, lat, cena.zona, cena.sul)
        return (e - cena.x0) / cena.px - 0.5, (cena.y0 - nn) / cena.px - 0.5

    blocos = set()
    for tx, ty in sel:
        c, r = pixels_da_cena(tx, ty)
        for bx in range(int(c.min()) // cena.bloco, int(c.max() + 1) // cena.bloco + 1):
            for by in range(int(r.min()) // cena.bloco, int(r.max() + 1) // cena.bloco + 1):
                if 0 <= bx < cena.blocos_x and 0 <= by * cena.bloco < cena.altura:
                    blocos.add((bx, by))
    blocos = sorted(blocos)
    mb = sum(cena.tams[by * cena.blocos_x + bx] for bx, by in blocos) / 1e6
    print(f"Baixando {len(blocos)} pedaços da cena (~{mb:.0f} MB)…", flush=True)
    feitos, inicio = 0, time.time()
    with ThreadPoolExecutor(PARALELO) as ex:
        for _ in ex.map(lambda b: cena.le_bloco(*b) is not None, blocos):
            feitos += 1
            if feitos % 25 == 0 or feitos == len(blocos):
                print(f"   {feitos}/{len(blocos)} ({time.time() - inicio:.0f}s)", flush=True)

    # mosaico da área (memória: ~ (área/2 m)² x 3 bytes)
    bx0, bx1 = min(b[0] for b in blocos), max(b[0] for b in blocos)
    by0, by1 = min(b[1] for b in blocos), max(b[1] for b in blocos)
    B = cena.bloco
    mos = np.zeros(((by1 - by0 + 1) * B, (bx1 - bx0 + 1) * B, 3), np.uint8)
    for bx, by in blocos:
        mos[(by - by0) * B:(by - by0 + 1) * B, (bx - bx0) * B:(bx - bx0 + 1) * B] = cena.le_bloco(bx, by)

    # realce de contraste (a cena vem escura): estica 1%–99,5% de cada cor e clareia um pouco
    validos = mos[mos.sum(axis=2) > 0]
    amostra = validos[:: max(1, len(validos) // 2_000_000)]
    lo = np.percentile(amostra, 1, axis=0)
    hi = np.percentile(amostra, 99.5, axis=0)
    lut = np.zeros((3, 256), np.uint8)
    for b in range(3):
        v = np.clip((np.arange(256) - lo[b]) / max(1, hi[b] - lo[b]), 0, 1) ** 0.85
        lut[b] = (v * 255).round()
        lut[b, 0] = 0
    print("Reprojetando e comprimindo…", flush=True)
    saida_tiles, atual = {}, {}
    H, W = mos.shape[:2]
    for k, (tx, ty) in enumerate(sel, 1):
        c, r = pixels_da_cena(tx, ty)
        c -= bx0 * B
        r -= by0 * B
        c0 = np.floor(c).astype(int)
        r0 = np.floor(r).astype(int)
        fc, fr = (c - c0)[..., None], (r - r0)[..., None]
        c0 = np.clip(c0, 0, W - 2)
        r0 = np.clip(r0, 0, H - 2)
        p = (mos[r0, c0] * (1 - fc) * (1 - fr) + mos[r0, c0 + 1] * fc * (1 - fr)
             + mos[r0 + 1, c0] * (1 - fc) * fr + mos[r0 + 1, c0 + 1] * fc * fr)
        p = p.round().astype(np.uint8)
        vazio = p.sum(axis=2) == 0
        out = np.stack([lut[b][p[..., b]] for b in range(3)], axis=2)
        im = Image.fromarray(np.dstack([out, np.where(vazio, 0, 255).astype(np.uint8)]), "RGBA")
        if vazio.all():
            continue
        atual[(tx, ty)] = im
        saida_tiles[(ZOOM_MAX, tx, ty)] = webp(im if vazio.any() else im.convert("RGB"))
        if k % 200 == 0:
            print(f"   {k}/{len(sel)}", flush=True)
    del mos

    for z in range(ZOOM_MAX - 1, ZOOM_MIN - 1, -1):
        pais = {}
        for (x, y), im in atual.items():
            pais.setdefault((x // 2, y // 2), []).append((x % 2, y % 2, im))
        novo = {}
        for (px, py), filhos in pais.items():
            tela = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
            for dx, dy, im in filhos:
                tela.paste(im, (dx * 256, dy * 256))
            novo[(px, py)] = tela.resize((256, 256), Image.LANCZOS)
            saida_tiles[(z, px, py)] = webp(novo[(px, py)])
        atual = novo

    rotulo = nome.split("-")[0].strip() if nome else trecho
    data = cena.nome.split("_")[4] if cena.nome.count("_") >= 4 else ""
    data_br = f"{data[6:8]}/{data[4:6]}/{data[:4]}" if len(data) == 8 else ""
    destino = destino or SAIDA / f"satelite_cbers_{trecho.replace('.', '').replace('/', '-')}.pmtiles"
    SAIDA.mkdir(exist_ok=True)
    with open(destino, "wb") as f:
        w = Writer(f)
        for (z, x, y) in sorted(saida_tiles, key=lambda t: zxy_to_tileid(*t)):
            w.write_tile(zxy_to_tileid(z, x, y), saida_tiles[(z, x, y)])
        w.finalize(
            {
                "tile_type": TileType.WEBP,
                "tile_compression": Compression.NONE,
                "min_lon_e7": int(caixa[0] * 1e7), "min_lat_e7": int(caixa[1] * 1e7),
                "max_lon_e7": int(caixa[2] * 1e7), "max_lat_e7": int(caixa[3] * 1e7),
                "center_zoom": 13,
                "center_lon_e7": int((caixa[0] + caixa[2]) / 2 * 1e7),
                "center_lat_e7": int((caixa[1] + caixa[3]) / 2 * 1e7),
            },
            {
                "app": "monitor-earth",
                "tipo": "satelite",
                "municipios": [f"Altamira-PA (ANM {rotulo} + {faixa_km:g} km)" if trecho == "851.332" else f"{nome} + {faixa_km:g} km"],
                "fonte": f"CBERS-4A WPM 2 m (INPE) {data_br}",
                "gerado": time.strftime("%Y-%m-%d"),
            },
        )
    print(f"\nArquivo: {destino}")
    print(f"Tamanho: {destino.stat().st_size / 1e6:.1f} MB  ({len(saida_tiles)} tiles)")
    return destino


if __name__ == "__main__":
    main()
