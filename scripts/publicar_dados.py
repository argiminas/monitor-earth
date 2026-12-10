"""
monitor-earth — envia os dados para o repositório PRIVADO do GitHub
(argiminas/monitor-earth-dados). Os celulares baixam de lá sozinhos.

- Pacote de dados (~41 MB): ramo "main"  → pacote.000, pacote.001… + versao.json
  (e pacote.zip inteiro, para versões antigas do app). Chamado automaticamente pelo empacotar.py.
- Base offline (~570 MB):  ramo "base"  → base.000, base.001… + versao.json
  Chamado automaticamente pelo base_offline.py.
Tudo vai em partes de 8 MB: o celular baixa 3 de cada vez e, se a internet falhar,
baixa de novo só a parte que caiu (o GitHub não deixa continuar um arquivo pela metade).

Também dá para rodar sozinho (envia o mais novo da pasta saida):
    python publicar_dados.py          → pacote de dados
    python publicar_dados.py --base   → base offline

Cada ramo guarda só a versão mais recente (o histórico é substituído a cada envio).
"""
import datetime
import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

PROJETO = Path(__file__).resolve().parent.parent
SAIDA = PROJETO / "saida"
PASTA = PROJETO / "satelite_cache" / "_publicar"   # pasta de trabalho (fora do git do app)
REPO = "https://github.com/argiminas/monitor-earth-dados.git"
PARTE = 8 * 1024 * 1024


def git(*args):
    r = subprocess.run(["git", *args], cwd=PASTA, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip())
    return r.stdout


def envia(ramo: str, preparar, versao: dict, rotulo: str) -> bool:
    """preparar(pasta) grava os arquivos; depois tudo vai para o ramo (substituindo o anterior)."""
    try:
        shutil.rmtree(PASTA, ignore_errors=True)
        PASTA.mkdir(parents=True, exist_ok=True)
        arquivos = preparar(PASTA)
        (PASTA / "versao.json").write_text(json.dumps(versao, ensure_ascii=False, indent=1), encoding="utf-8")
        git("init", "-q", "-b", ramo)
        git("add", *arquivos, "versao.json")
        git("-c", "user.name=monitor-earth", "-c", "user.email=monitor-earth@users.noreply.github.com",
            "commit", "-q", "-m", f"{rotulo} {versao['versao']}")
        git("remote", "add", "origin", REPO)
        git("push", "-q", "-f", "origin", ramo)
    except FileNotFoundError:
        print("[envio] O Git não está instalado neste computador. O arquivo ficou só na pasta saida.")
        return False
    except Exception as erro:
        print(f"[envio] Não deu para enviar (sem internet?): {erro}")
        print("        O arquivo está na pasta saida. Para tentar de novo, rode o publicar_dados.py.")
        return False
    finally:
        shutil.rmtree(PASTA, ignore_errors=True)
    print("Enviado! Os celulares baixam sozinhos na próxima vez que abrirem o app com internet.")
    return True


def divide(arquivo: Path, pasta: Path, prefixo: str) -> list:
    """Corta o arquivo em partes de PARTE bytes: prefixo.000, prefixo.001…"""
    partes = []
    with open(arquivo, "rb") as f:
        i = 0
        while True:
            bloco = f.read(PARTE)
            if not bloco:
                break
            nome = f"{prefixo}.{i:03d}"
            (pasta / nome).write_bytes(bloco)
            partes.append({"nome": nome, "bytes": len(bloco)})
            i += 1
    return partes


def publica(pacote: Path) -> bool:
    """Pacote de dados (ramo main)."""
    pacote = Path(pacote)
    try:
        with zipfile.ZipFile(pacote) as z:
            meta = json.loads(z.read("pacote.json"))
    except Exception as erro:
        print(f"\n[envio] Pacote inválido, nada enviado: {erro}")
        return False
    versao = {
        "app": "monitor-earth", "tipo": "pacote",
        "versao": meta.get("gerado") or datetime.datetime.now().isoformat(timespec="seconds"),
        "arquivo": pacote.name, "bytes": pacote.stat().st_size, "partes": [],
        "enviado": datetime.datetime.now().isoformat(timespec="seconds"),
    }

    def preparar(pasta):
        versao["partes"] = divide(pacote, pasta, "pacote")
        shutil.copyfile(pacote, pasta / "pacote.zip")
        (pasta / "README.md").write_text(
            "Dados do monitor-earth (PRIVADO). Gerado pelo empacotar.bat — não editar à mão.\n"
            "A base offline fica no ramo 'base'.\n", encoding="utf-8")
        return [p["nome"] for p in versao["partes"]] + ["pacote.zip", "README.md"]

    print(f"\nEnviando o pacote para os celulares ({pacote.stat().st_size / 1e6:.0f} MB)…", flush=True)
    return envia("main", preparar, versao, "Pacote")


def publica_base(base: Path) -> bool:
    """Base offline (ramo base), em partes de 8 MB."""
    base = Path(base)
    try:
        with zipfile.ZipFile(base) as z:
            meta = json.loads(z.read("base.json"))
    except Exception as erro:
        print(f"\n[envio] Base inválida, nada enviada: {erro}")
        return False
    tamanho = base.stat().st_size
    mtime = datetime.datetime.fromtimestamp(base.stat().st_mtime).isoformat(timespec="seconds")
    partes = []

    def preparar(pasta):
        partes.extend(divide(base, pasta, "base"))
        return [p["nome"] for p in partes]

    versao = {
        "app": "monitor-earth", "tipo": "base",
        "versao": mtime,                       # muda sempre que a base é gerada de novo
        "gerado": meta.get("gerado"), "areas": meta.get("areas"),
        "arquivo": base.name, "bytes": tamanho, "partes": partes,
        "enviado": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    print(f"\nEnviando a base offline para os celulares ({tamanho / 1e6:.0f} MB, pode levar alguns minutos)…", flush=True)
    return envia("base", preparar, versao, "Base")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    eh_base = "--base" in sys.argv
    if args:
        alvo = Path(args[0])
    else:
        padrao = "base-offline_*.zip" if eh_base else "monitor-earth_*.zip"
        achados = sorted(SAIDA.glob(padrao), key=lambda p: p.stat().st_mtime, reverse=True)
        if not achados:
            sys.exit(f"Nada em saida/ ({padrao}). Gere o arquivo primeiro.")
        alvo = achados[0]
    ok = publica_base(alvo) if eh_base else publica(alvo)
    sys.exit(0 if ok else 1)
