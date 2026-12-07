# monitor-earth

"Google Earth" da Argiminas no iPhone, offline e somente leitura.

O projeto é separado do monitor-anm e do monitor-dou: não usa nem altera nada deles.

## Como funciona

1. **No PC:** organize tudo no Google Earth Pro, como de costume, e exporte "Meus lugares" como `.kmz` para esta pasta.
2. **Empacotar:** dê dois cliques em `scripts\empacotar.bat`. Ele lê o `.kmz` mais recente desta pasta (o original nunca é alterado) e gera
   `saida\monitor-earth_AAAA-MM-DD.zip`, com as fotos de drone convertidas para WebP (~10 vezes menor).
3. **No iPhone:** abra o app e toque em **Camadas › Importar pacote (.zip)**. O pacote fica salvo no aparelho.

## Pastas do app

| No app | Pasta no Google Earth | Ao abrir |
|---|---|---|
| ANM | PROCESSOS | ligada |
| LAO | LICENÇAS | ligada |
| TERRENOS | TERRENOS | ligada |
| SONDAGENS | SONDAGEM | desligada (muitos itens) |
| DRONES | DRONES | desligada |

Para mudar isso, edite a lista `CATEGORIAS` no início de `scripts/empacotar.py`.

## Arquivos

- `app/` — o aplicativo (PWA): mapa MapLibre, painel de camadas, balões. Não tem dados dentro.
- `scripts/empacotar.py` — converte o KMZ em pacote.
- `saida/` — pacotes gerados.

## Teste no PC

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

Depois abra `http://127.0.0.1:8765/app/?pacote=../saida/monitor-earth_AAAA-MM-DD.zip`.

## Pendências

- Mapa base offline (ortofotos SC 1 m + CBERS 2 m em Altamira). Hoje o fundo de satélite vem da internet (Esri).
- Hospedagem gratuita do app (precisa de HTTPS para instalar no iPhone).
