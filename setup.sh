#!/bin/sh
# One-time setup for word-by-word timing: a Python venv with CTranslate2 + the Whisper base.en model.
# Downloads about 80 MB of packages and a 140 MB model. Everything lives in ~/.local/share/lyrics-projector.
set -e
DIR="$HOME/.local/share/lyrics-projector"
mkdir -p "$DIR/models/base.en"
if [ ! -x "$DIR/venv/bin/python" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv -q "$DIR/venv"
    uv pip install -q --python "$DIR/venv/bin/python" ctranslate2 tokenizers numpy
  else
    python3 -m venv "$DIR/venv"
    "$DIR/venv/bin/pip" install -q ctranslate2 tokenizers numpy
  fi
fi
cd "$DIR/models/base.en"
for f in config.json tokenizer.json vocabulary.txt model.bin; do
  [ -s "$f" ] || curl -sSfL -o "$f" "https://huggingface.co/Systran/faster-whisper-base.en/resolve/main/$f"
done
echo "Word timing ready. Start the projector with: python3 serve.py"
