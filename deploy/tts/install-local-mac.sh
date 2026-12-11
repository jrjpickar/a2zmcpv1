#!/usr/bin/env bash
set -euo pipefail
umask 077
source_dir=$(cd "$(dirname "$0")" && pwd)
runtime_dir=${1:-"$HOME/.local/share/a2z-jose-voice"}
python3 -c 'import sys; assert (3,10) <= sys.version_info[:2] <= (3,12), "Use Python 3.10–3.12 for this tested Intel Mac runtime."'
mkdir -p "$runtime_dir/service"
python3 -m venv "$runtime_dir/venv"
"$runtime_dir/venv/bin/python" -m pip install --only-binary=:all: -r "$source_dir/requirements-mac.txt"
"$runtime_dir/venv/bin/python" -m pip install --no-deps 'https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl'
"$runtime_dir/venv/bin/python" "$source_dir/fetch-torch-models.py" "$runtime_dir/models"
for file in app.py engine.py torch_engine.py benchmark.py test_service.py; do
  cp "$source_dir/$file" "$runtime_dir/service/$file"
done
printf 'Local CPU voice installed at %s\n' "$runtime_dir"
printf 'Start it with: bash "%s/run-local-mac.sh" "%s"\n' "$source_dir" "$runtime_dir"
