"""
monitor-earth — envia o pacote de dados para o repositório PRIVADO do GitHub
(argiminas/monitor-earth-dados). Os celulares baixam de lá sozinhos.

Chamado automaticamente pelo empacotar.py. Também dá para rodar sozinho
(envia o pacote mais novo da pasta saida):  python publicar_dados.py

O repositório guarda só o pacote mais recente (o histórico é substituído a cada envio),
para não crescer sem parar.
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


def git(*args):
    r = subprocess.run(["git", *args], cwd=PASTA, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip())
    return r.stdout


def publica(pacote: Path) -> bool:
    pacote = Path(pacote)
    try:
        with zipfile.ZipFile(pacote) as z:
            meta = json.loads(z.read("pacote.json"))
    except Exception as erro:
        print(f"\n[envio] Pacote inválido, nada enviado: {erro}")
        return False
    versao = {
        "app": "monitor-earth",
        "versao": meta.get("gerado") or datetime.datetime.now().isoformat(timespec="seconds"),
        "arquivo": pacote.name,
        "bytes": pacote.stat().st_size,
        "enviado": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    print(f"\nEnviando para os celulares ({pacote.stat().st_size / 1e6:.0f} MB)…", flush=True)
    try:
        shutil.rmtree(PASTA, ignore_errors=True)
        PASTA.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(pacote, PASTA / "pacote.zip")
        (PASTA / "versao.json").write_text(json.dumps(versao, ensure_ascii=False, indent=1), encoding="utf-8")
        (PASTA / "README.md").write_text(
            "Dados do monitor-earth (PRIVADO). Gerado pelo empacotar.bat — não editar à mão.\n", encoding="utf-8")
        git("init", "-q", "-b", "main")
        git("add", "pacote.zip", "versao.json", "README.md")
        git("-c", "user.name=monitor-earth", "-c", "user.email=monitor-earth@users.noreply.github.com",
            "commit", "-q", "-m", f"Pacote {versao['versao']}")
        git("remote", "add", "origin", REPO)
        git("push", "-q", "-f", "origin", "main")
    except FileNotFoundError:
        print("[envio] O Git não está instalado neste computador. O pacote ficou só na pasta saida.")
        return False
    except Exception as erro:
        print(f"[envio] Não deu para enviar (sem internet?): {erro}")
        print("        O pacote está na pasta saida. Para tentar de novo: python publicar_dados.py")
        return False
    finally:
        shutil.rmtree(PASTA, ignore_errors=True)
    print("Enviado! Os celulares baixam sozinhos na próxima vez que abrirem o app com internet.")
    return True


if __name__ == "__main__":
    if len(sys.argv) > 1:
        alvo = Path(sys.argv[1])
    else:
        pacotes = sorted(SAIDA.glob("monitor-earth_*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not pacotes:
            sys.exit("Nenhum pacote em saida/. Rode o empacotar.bat primeiro.")
        alvo = pacotes[0]
    sys.exit(0 if publica(alvo) else 1)
