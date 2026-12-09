"""
monitor-earth — BASE OFFLINE (um arquivo só com todo o "fundo" do mapa)

Gera  saida/base-offline_AAAA-MM-DD.zip  com:
  - satélite das cidades de SC (ortofoto SDS/SC 2012, ~1 m)
  - satélite de Altamira-PA (CBERS-4A 2 m, polígono do processo + faixa)
  - mapa de ruas (OpenStreetMap) e relevo
Importa-se UMA vez no iPhone. Os dados (pacote monitor-earth_….zip) continuam separados,
porque mudam sempre e são pequenos.

Uso:  python base_offline.py "Criciuma" "Urussanga" ...   (cidades de SC)
Tudo o que já foi baixado fica em satelite_cache/: rodar de novo só baixa o que falta.
"""
import json
import shutil
import sys
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mapa_offline  # noqa: E402
import satelite  # noqa: E402
import satelite_cbers  # noqa: E402

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"
TEMP = PROJETO / "satelite_cache" / "_base"
ALTAMIRA = ("851.332", 5.0)  # processo ANM e faixa em km


def main():
    nomes = [a for a in sys.argv[1:] if not a.startswith("--")] or ["Urussanga"]
    inicio = time.time()
    # se uma rodada anterior parou no meio, as partes já prontas (da mesma lista de cidades) são reaproveitadas
    TEMP.mkdir(parents=True, exist_ok=True)
    lista = TEMP / "cidades.txt"
    if not lista.exists() or lista.read_text(encoding="utf-8") != "|".join(nomes):
        shutil.rmtree(TEMP)
        TEMP.mkdir(parents=True)
        lista.write_text("|".join(nomes), encoding="utf-8")

    print("=== 1/3  Satélite das cidades de SC ===", flush=True)
    sc = TEMP / "satelite_sc.pmtiles"
    if sc.exists() and (TEMP / "cidades_sc.json").exists():
        cidades = json.loads((TEMP / "cidades_sc.json").read_text(encoding="utf-8"))
        print("   já pronto (rodada anterior)")
    else:
        _, cidades = satelite.main(nomes, sc)
        (TEMP / "cidades_sc.json").write_text(json.dumps(cidades, ensure_ascii=False), encoding="utf-8")
    print("\n=== 2/3  Satélite de Altamira (CBERS) ===", flush=True)
    alt = TEMP / "satelite_altamira.pmtiles"
    if alt.exists():
        print("   já pronto (rodada anterior)")
    else:
        satelite_cbers.main(ALTAMIRA[0], ALTAMIRA[1], satelite_cbers.CENA, alt.with_suffix(".tmp"))
        alt.with_suffix(".tmp").replace(alt)  # só vira "pronto" quando terminou inteiro
    print("\n=== 3/3  Mapa de ruas e relevo ===", flush=True)
    areas = mapa_offline.main(nomes, TEMP)

    hoje = time.strftime("%Y-%m-%d")
    destino = SAIDA / f"base-offline_{hoje}.zip"
    SAIDA.mkdir(exist_ok=True)
    manifesto = {
        "app": "monitor-earth", "tipo": "base", "gerado": hoje, "areas": areas,
        "satelites": [
            {"arquivo": "satelite_sc.pmtiles", "nome": ", ".join(cidades), "fonte": "Ortofoto SDS/SC 2012"},
            {"arquivo": "satelite_altamira.pmtiles", "nome": f"Altamira-PA (ANM {ALTAMIRA[0]} + {ALTAMIRA[1]:g} km)",
             "fonte": "CBERS-4A 2 m (INPE)"},
        ],
        "ruas": "ruas.pmtiles", "relevo": "relevo.pmtiles",
    }
    # sem compressão: o iPhone lê cada parte por pedaços, sem carregar tudo na memória
    with zipfile.ZipFile(destino, "w", zipfile.ZIP_STORED) as z:
        z.writestr("base.json", json.dumps(manifesto, ensure_ascii=False))
        for nome in ("satelite_sc.pmtiles", "satelite_altamira.pmtiles", "ruas.pmtiles", "relevo.pmtiles"):
            z.write(TEMP / nome, nome)
    shutil.rmtree(TEMP, ignore_errors=True)

    # deixa na saida só a base nova (e o pacote de dados); arquivos avulsos antigos saem
    for velho in [*SAIDA.glob("base-offline_*.zip"), *SAIDA.glob("satelite_*.pmtiles"), *SAIDA.glob("mapa-offline_*.zip")]:
        if velho != destino:
            velho.unlink()
            print(f"Apagado (substituído pela base): {velho.name}")

    print(f"\nArquivo: {destino}")
    print(f"Tamanho: {destino.stat().st_size / 1e6:.0f} MB  ·  {time.time() - inicio:.0f} s")
    # envia para o repositório privado: os celulares instalam sozinhos
    if "--sem-enviar" not in sys.argv:
        from publicar_dados import publica_base
        publica_base(destino)


if __name__ == "__main__":
    main()
