"""
monitor-earth — empacotador

Lê o KMZ exportado do Google Earth Pro ("Meus lugares") e gera um pacote leve
(saida/monitor-earth_AAAA-MM-DD.zip) para o app do iPhone.

Uso:  python empacotar.py [caminho_do_kmz]
Sem argumento, usa o .kmz mais recente da pasta do projeto.

O KMZ original NUNCA é alterado: ele só é lido.
"""
import colorsys
import datetime
import html
import io
import json
import math
import re
import sys
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit("Falta a biblioteca Pillow. Rode:  python -m pip install --user pillow")

Image.MAX_IMAGE_PIXELS = None

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"

# (nome no app, nome da pasta no Google Earth, ligada ao abrir o app)
CATEGORIAS = [
    ("ANM", "PROCESSOS", True),
    ("LAO", "LICENCAS", True),
    ("TERRENOS", "TERRENOS", True),
    ("SONDAGENS", "SONDAGEM", False),
    ("DRONES", "DRONES", False),
]

# cores das bolinhas dos furos (ícone laranja e ícone lilás/roxo do Google Earth)
COR_LARANJA = "#ffd400"  # amarelo
COR_ROXO = "#e53935"     # vermelho

WEBP_QUALIDADE = 80
DRONE_LADO_MAX = 4096  # px; maior lado da ortofoto no pacote
CASAS_DECIMAIS = 6     # ~0,1 m

KML = "{http://www.opengis.net/kml/2.2}"
GX = "{http://www.google.com/kml/ext/2.2}"


def normaliza(txt):
    txt = unicodedata.normalize("NFKD", txt or "").encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", txt).strip().upper()


def tag(el):
    return el.tag.split("}")[-1]


def kml_cor(aabbggrr, padrao=("#ffffff", 1.0)):
    """Cor do KML (aabbggrr) -> ('#rrggbb', opacidade)."""
    c = (aabbggrr or "").strip().lstrip("#")
    if len(c) != 8:
        return padrao
    a, b, g, r = c[0:2], c[2:4], c[4:6], c[6:8]
    return f"#{r}{g}{b}", round(int(a, 16) / 255, 2)


# ---------------------------------------------------------------- estilos
def le_estilos(root):
    estilos, mapas = {}, {}
    for st in root.iter(KML + "Style"):
        if st.get("id"):
            estilos["#" + st.get("id")] = st
    for sm in root.iter(KML + "StyleMap"):
        if not sm.get("id"):
            continue
        for par in sm.findall(KML + "Pair"):
            if (par.findtext(KML + "key") or "").strip() == "normal":
                url = (par.findtext(KML + "styleUrl") or "").strip()
                inline = par.find(KML + "Style")
                mapas["#" + sm.get("id")] = inline if inline is not None else url
    return estilos, mapas


def resolve_estilo(pm, estilos, mapas):
    st = pm.find(KML + "Style")
    if st is None:
        url = (pm.findtext(KML + "styleUrl") or "").strip()
        url = "#" + url.split("#", 1)[-1] if "#" in url else url
        alvo = mapas.get(url, url)
        st = alvo if isinstance(alvo, ET.Element) else estilos.get(alvo)
    s = {"linha": "#ffffff", "linhaOp": 1.0, "espessura": 1.5,
         "preench": "#ffffff", "preenchOp": 0.25, "temPreench": True, "temContorno": True,
         "ponto": "#ffd400"}
    if st is None:
        return s
    ls = st.find(KML + "LineStyle")
    if ls is not None:
        s["linha"], s["linhaOp"] = kml_cor(ls.findtext(KML + "color"), (s["linha"], 1.0))
        try:
            s["espessura"] = max(0.5, float(ls.findtext(KML + "width") or 1.5))
        except ValueError:
            pass
    ps = st.find(KML + "PolyStyle")
    if ps is not None:
        s["preench"], s["preenchOp"] = kml_cor(ps.findtext(KML + "color"), (s["preench"], 0.25))
        if (ps.findtext(KML + "fill") or "1").strip() == "0":
            s["temPreench"] = False
        if (ps.findtext(KML + "outline") or "1").strip() == "0":
            s["temContorno"] = False
    ic = st.find(KML + "IconStyle")
    if ic is not None:
        if ic.findtext(KML + "color"):
            s["ponto"], _ = kml_cor(ic.findtext(KML + "color"))
        href = (ic.findtext(f"{KML}Icon/{KML}href") or "").strip()
        if href:
            s["_icone"] = href
            try:
                s["tam"] = round(float(ic.findtext(KML + "scale") or 1), 2)
            except ValueError:
                s["tam"] = 1
            # ícones padrão do Google (alfinetes): usa a cor do nome
            m = re.search(r"/(ylw|red|grn|blue|wht|ltblu|pink|purple|orange)[-_]", href)
            if m and not ic.findtext(KML + "color"):
                s["ponto"] = {"ylw": "#ffd400", "red": "#e53935", "grn": "#43a047", "blue": "#1e88e5", "wht": "#ffffff",
                              "ltblu": "#4fc3f7", "pink": "#f06292", "purple": "#8e24aa", "orange": "#fb8c00"}[m.group(1)]
    return s


# ---------------------------------------------------------------- balões
class TabelaHTML(HTMLParser):
    """Extrai linhas (atributo, valor, link) das tabelas HTML dos balões."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.linhas, self.textos = [], []
        self._linha = None
        self._cel = None
        self._ignorar = 0

    def handle_starttag(self, t, attrs):
        if t in ("style", "script", "head"):
            self._ignorar += 1
        elif t == "tr":
            self._linha = []
        elif t in ("td", "th") and self._linha is not None:
            self._cel = {"txt": "", "href": None, "th": t == "th"}
        elif t == "a" and self._cel is not None:
            href = dict(attrs).get("href")
            if href:
                self._cel["href"] = href.strip()
        elif t == "br" and self._cel is not None:
            self._cel["txt"] += " "

    def handle_endtag(self, t):
        if t in ("style", "script", "head"):
            self._ignorar = max(0, self._ignorar - 1)
        elif t in ("td", "th") and self._cel is not None and self._linha is not None:
            self._linha.append(self._cel)
            self._cel = None
        elif t == "tr" and self._linha is not None:
            self.linhas.append(self._linha)
            self._linha = None

    def handle_data(self, d):
        if self._ignorar:
            return
        if self._cel is not None:
            self._cel["txt"] += d
        elif d.strip():
            self.textos.append(d.strip())


def limpa(t):
    return re.sub(r"\s+", " ", t or "").strip()


def le_balao(pm):
    desc = pm.findtext(KML + "description") or ""
    linhas = []
    texto = ""
    if "<" in desc:
        p = TabelaHTML()
        try:
            p.feed(desc)
        except Exception:
            pass
        for cels in p.linhas:
            if len(cels) == 2 and not (cels[0]["th"] and cels[1]["th"]):
                k, v = limpa(cels[0]["txt"]), limpa(cels[1]["txt"])
                if k and not re.fullmatch(r"[-_=\s]+", k):
                    href = html.unescape(html.unescape(cels[1]["href"] or ""))
                    linhas.append([k, v, href] if href and href.startswith("http") else [k, v])
        if not linhas:
            texto = limpa(" ".join(p.textos))
    else:
        texto = limpa(html.unescape(desc))
    # ExtendedData (Data e SimpleData) que não estejam na tabela
    vistos = {normaliza(l[0]) for l in linhas}
    for d in pm.iter(KML + "Data"):
        k = d.get("name") or ""
        v = limpa(d.findtext(KML + "value"))
        if k and normaliza(k) not in vistos:
            linhas.append([k, v])
    for d in pm.iter(KML + "SimpleData"):
        k = d.get("name") or ""
        if k and normaliza(k) not in vistos:
            linhas.append([k, limpa(d.text)])
    b = {}
    if linhas:
        b["l"] = linhas
    if texto:
        b["t"] = texto[:2000]
    return b


# ---------------------------------------------------------------- geometria
def coords(el):
    out = []
    for p in (el.text or "").split():
        partes = p.split(",")
        if len(partes) >= 2:
            try:
                out.append([round(float(partes[0]), CASAS_DECIMAIS), round(float(partes[1]), CASAS_DECIMAIS)])
            except ValueError:
                pass
    return out


def geometrias(pm):
    pts, lin, pol = [], [], []
    for g in pm.iter():
        t = tag(g)
        if t == "Point":
            c = g.find(KML + "coordinates")
            if c is not None and coords(c):
                pts.append(coords(c)[0])
        elif t == "LineString":
            c = g.find(KML + "coordinates")
            if c is not None and len(coords(c)) >= 2:
                lin.append(coords(c))
        elif t == "Polygon":
            aneis = []
            ext = g.find(f"{KML}outerBoundaryIs/{KML}LinearRing/{KML}coordinates")
            if ext is None or len(coords(ext)) < 4:
                continue
            aneis.append(coords(ext))
            for i in g.findall(f"{KML}innerBoundaryIs/{KML}LinearRing/{KML}coordinates"):
                if len(coords(i)) >= 4:
                    aneis.append(coords(i))
            pol.append(aneis)
    gs = []
    if pts:
        gs.append({"type": "Point", "coordinates": pts[0]} if len(pts) == 1 else {"type": "MultiPoint", "coordinates": pts})
    if lin:
        gs.append({"type": "LineString", "coordinates": lin[0]} if len(lin) == 1 else {"type": "MultiLineString", "coordinates": lin})
    if pol:
        gs.append({"type": "Polygon", "coordinates": pol[0]} if len(pol) == 1 else {"type": "MultiPolygon", "coordinates": pol})
    return gs


def cantos_overlay(go):
    """Cantos [NO, NE, SE, SO] em [lon, lat] de um GroundOverlay."""
    quad = go.find(f"{GX}LatLonQuad/{KML}coordinates")
    if quad is not None:
        c = coords(quad)  # SO, SE, NE, NO
        if len(c) == 4:
            return [c[3], c[2], c[1], c[0]]
    box = go.find(KML + "LatLonBox")
    if box is None:
        return None
    n, s = float(box.findtext(KML + "north")), float(box.findtext(KML + "south"))
    e, w = float(box.findtext(KML + "east")), float(box.findtext(KML + "west"))
    rot = math.radians(float(box.findtext(KML + "rotation") or 0))
    cx, cy = (e + w) / 2, (n + s) / 2
    k = math.cos(math.radians(cy))
    out = []
    for x, y in ((w, n), (e, n), (e, s), (w, s)):
        dx, dy = (x - cx) * k, y - cy
        rx = dx * math.cos(rot) - dy * math.sin(rot)
        ry = dx * math.sin(rot) + dy * math.cos(rot)
        out.append([round(cx + rx / k, 7), round(cy + ry, 7)])
    return out


# ---------------------------------------------------------------- principal
class Empacotador:
    def __init__(self, kmz):
        self.kmz = zipfile.ZipFile(kmz)
        nome_kml = next(n for n in self.kmz.namelist() if n.lower().endswith(".kml"))
        dados = self.kmz.read(nome_kml)
        # o Google Earth às vezes usa o prefixo xsi sem declarar
        if b"xmlns:xsi" not in dados[:2000]:
            dados = dados.replace(b"<kml ", b'<kml xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ', 1)
        self.root = ET.fromstring(dados)
        self.estilos, self.mapas = le_estilos(self.root)
        self.feicoes = {}   # categoria -> lista de features
        self.baloes = {}
        self.imagens = {}   # caminho no pacote -> bytes
        self.prox_id = 0
        self._cores = {}
        self.contagem = {}

    def novo_id(self):
        self.prox_id += 1
        return self.prox_id

    def cor_do_icone(self, href):
        """Cor da bolinha conforme a cor do ícone no Google Earth.
        Pedido do usuário: ícone laranja -> amarelo; ícone lilás/roxo -> vermelho."""
        if href not in self.kmz.namelist():
            return None
        if href not in self._cores:
            im = Image.open(io.BytesIO(self.kmz.read(href))).convert("RGBA")
            matizes = []
            for r, g, b, a in im.getdata():
                if a < 128:
                    continue
                h, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
                if s > 0.35 and v > 0.25:
                    matizes.append(h * 360)
            cor = None
            if matizes:
                h = sorted(matizes)[len(matizes) // 2]
                cor = COR_ROXO if 250 <= h <= 330 else COR_LARANJA
            self._cores[href] = cor
        return self._cores[href]

    def icone(self, href):
        """Copia o ícone do KMZ (ex.: files/Layer0_Symbol_xxx.png) para o pacote; devolve o nome."""
        if href not in self.kmz.namelist():
            return None  # ícone da internet (alfinete do Google): o app desenha um círculo colorido
        nome = re.sub(r"[^A-Za-z0-9_.-]", "_", href.rsplit("/", 1)[-1].rsplit(".", 1)[0])
        caminho = f"icones/{nome}.png"
        if caminho not in self.imagens:
            im = Image.open(io.BytesIO(self.kmz.read(href))).convert("RGBA")
            buf = io.BytesIO()
            im.save(buf, "PNG", optimize=True)
            self.imagens[caminho] = buf.getvalue()
        return nome

    def pasta_raiz(self):
        for f in self.root.iter(KML + "Folder"):
            if normaliza(f.findtext(KML + "name")) == "MEUS LUGARES":
                return f
        return self.root.find(KML + "Document") or self.root

    def no_placemark(self, pm, cat):
        gs = geometrias(pm)
        if not gs:
            return None
        fid = self.novo_id()
        nome = limpa(pm.findtext(KML + "name"))
        est = resolve_estilo(pm, self.estilos, self.mapas)
        href = est.pop("_icone", None)
        est.pop("tam", None)
        if href and gs[0]["type"].endswith("Point"):
            cor = self.cor_do_icone(href)
            if cor:
                est["ponto"] = cor
        for g in gs:
            props = {"id": fid, "n": nome, **est}
            self.feicoes[cat].append({"type": "Feature", "geometry": g, "properties": props})
        b = le_balao(pm)
        if b:
            self.baloes[fid] = b
        self.contagem[cat] = self.contagem.get(cat, 0) + 1
        tipo = "ponto" if gs[0]["type"].endswith("Point") else ("linha" if "Line" in gs[0]["type"] else "area")
        return {"t": "p", "id": fid, "n": nome or "(sem nome)", "g": tipo}

    def no_overlay(self, go, cat):
        href = (go.findtext(f"{KML}Icon/{KML}href") or "").strip()
        cantos = cantos_overlay(go)
        if not href or not cantos or href not in self.kmz.namelist():
            print(f"  ! drone ignorado (sem imagem ou posição): {limpa(go.findtext(KML + 'name'))}")
            return None
        oid = self.novo_id()
        im = Image.open(io.BytesIO(self.kmz.read(href)))
        im.load()
        if max(im.size) > DRONE_LADO_MAX:
            im.thumbnail((DRONE_LADO_MAX, DRONE_LADO_MAX))
        buf = io.BytesIO()
        im.save(buf, "WEBP", quality=WEBP_QUALIDADE, method=4)
        caminho = f"drones/{oid}.webp"
        self.imagens[caminho] = buf.getvalue()
        self.contagem[cat] = self.contagem.get(cat, 0) + 1
        return {"t": "o", "id": oid, "n": limpa(go.findtext(KML + "name")) or "(drone)", "img": caminho, "c": cantos}

    def no_pasta(self, pasta, cat, nome=None):
        filhos = []
        for ch in pasta:
            t = tag(ch)
            no = None
            if t in ("Folder", "Document"):
                no = self.no_pasta(ch, cat)
            elif t == "Placemark":
                no = self.no_placemark(ch, cat)
            elif t == "GroundOverlay":
                no = self.no_overlay(ch, cat)
            if no:
                filhos.append(no)
        if not filhos:
            return None
        return {"t": "f", "id": self.novo_id(), "n": nome or limpa(pasta.findtext(KML + "name")), "c": filhos}

    def executar(self):
        raiz = self.pasta_raiz()
        pastas = {normaliza(f.findtext(KML + "name")): f for f in raiz.findall(KML + "Folder")}
        arvore = []
        for nome_app, nome_ge, ligada in CATEGORIAS:
            pasta = pastas.get(normaliza(nome_ge))
            if pasta is None:
                print(f"  ! pasta '{nome_ge}' não encontrada no KMZ — {nome_app} ficará vazio")
                continue
            print(f"  {nome_app:<10} (pasta {nome_ge})…", flush=True)
            self.feicoes[nome_app] = []
            no = self.no_pasta(pasta, nome_app, nome_app)
            if no:
                no["cat"] = nome_app
                no["on"] = ligada
                arvore.append(no)
        return arvore


INCLUIR_SATELITE = False


def main():
    global INCLUIR_SATELITE
    enviar = "--sem-enviar" not in sys.argv
    if not enviar:
        sys.argv.remove("--sem-enviar")
    if "--com-satelite" in sys.argv:
        INCLUIR_SATELITE = True
        sys.argv.remove("--com-satelite")
    if len(sys.argv) > 1:
        kmz = Path(sys.argv[1])
    else:
        kmzs = sorted(PROJETO.glob("*.kmz"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not kmzs:
            sys.exit(f"Nenhum .kmz encontrado em {PROJETO}")
        kmz = kmzs[0]
    print(f"Lendo {kmz.name} ({kmz.stat().st_size / 1e6:.0f} MB)…")
    e = Empacotador(kmz)
    arvore = e.executar()

    hoje = datetime.date.today().isoformat()
    meta = {
        "app": "monitor-earth",
        "versao": 1,
        "gerado": datetime.datetime.now().isoformat(timespec="seconds"),
        "origem": kmz.name,
        "arvore": arvore,
        "camadas": [c for c in e.feicoes if e.feicoes[c]],
        "icones": sorted(c.split("/")[1].rsplit(".", 1)[0] for c in e.imagens if c.startswith("icones/")),
    }
    SAIDA.mkdir(exist_ok=True)
    destino = SAIDA / f"monitor-earth_{hoje}.zip"
    # Satélite offline: por padrão fica SEPARADO (arquivo .pmtiles importado uma vez no iPhone),
    # para o pacote de dados continuar leve. Com --com-satelite ele entra junto no .zip.
    satelite = None
    if INCLUIR_SATELITE:
        satelites = sorted(SAIDA.glob("satelite_*.pmtiles"), key=lambda p: p.stat().st_mtime, reverse=True)
        satelite = satelites[0] if satelites else None
    if satelite:
        meta["satelite"] = satelite.stem.replace("satelite_", "")
    tamanhos = {}
    # imagens e satélite SEM compressão (o iPhone lê por pedaços, sem carregar tudo na memória);
    # só os textos (JSON) são comprimidos
    with zipfile.ZipFile(destino, "w", zipfile.ZIP_STORED) as z:
        if satelite:
            print(f"Incluindo satélite: {satelite.name} ({satelite.stat().st_size / 1e6:.0f} MB)")
            z.write(satelite, "satelite.pmtiles")
        z.writestr("pacote.json", json.dumps(meta, ensure_ascii=False, separators=(",", ":")), compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("baloes.json", json.dumps(e.baloes, ensure_ascii=False, separators=(",", ":")), compress_type=zipfile.ZIP_DEFLATED)
        for cat, feats in e.feicoes.items():
            if feats:
                z.writestr(f"camadas/{cat}.geojson",
                           json.dumps({"type": "FeatureCollection", "features": feats}, ensure_ascii=False, separators=(",", ":")), compress_type=zipfile.ZIP_DEFLATED)
        for caminho, dados in e.imagens.items():
            z.writestr(zipfile.ZipInfo(caminho), dados, compress_type=zipfile.ZIP_STORED)
        for i in z.infolist():
            cat = i.filename.split("/")[0].replace(".pmtiles", " (satélite)")
            tamanhos[cat] = tamanhos.get(cat, 0) + i.compress_size

    print("\nItens por pasta:")
    for nome_app, _, ligada in CATEGORIAS:
        print(f"  {nome_app:<10} {e.contagem.get(nome_app, 0):>6} itens   {'ligada' if ligada else 'desligada'} ao abrir")
    print("\nTamanho no pacote:")
    for k, v in sorted(tamanhos.items(), key=lambda kv: -kv[1]):
        print(f"  {k:<16} {v / 1e6:7.1f} MB")
    print(f"\nPacote: {destino}")
    print(f"Tamanho total: {destino.stat().st_size / 1e6:.1f} MB (o KMZ original tinha {kmz.stat().st_size / 1e6:.0f} MB)")
    # só o pacote novo fica na pasta saida (as versões anteriores são apagadas)
    for velho in SAIDA.glob("monitor-earth_*.zip"):
        if velho != destino:
            velho.unlink()
            print(f"Versão anterior apagada: {velho.name}")
    # envia para o repositório privado: os celulares se atualizam sozinhos
    if enviar:
        from publicar_dados import publica
        publica(destino)


if __name__ == "__main__":
    main()
