#!/bin/sh
# Correr EN el box, desde la carpeta copiada en /data/workspace/cotizador (usa sudo).
set -eu
cd /data/workspace/cotizador
mkdir -p home
# Las tarifas reales no van en el repo: créalas a partir de tarifas.ejemplo.json.
test -s tarifas.json
( umask 077; sed -n 's/^ACP_AGENT_TOKEN=/COTIZAR_TOKEN=/p' ../ghosty-lite/lite.env > cotizador.env )
test -s cotizador.env
sudo cp deploy/cotizador.service /etc/systemd/system/cotizador.service
sudo systemctl daemon-reload
sudo systemctl enable cotizador
sudo systemctl restart cotizador
