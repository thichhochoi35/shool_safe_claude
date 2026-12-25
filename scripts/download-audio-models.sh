#!/bin/sh
set -e
B=https://github.com/k2-fsa/sherpa-onnx/releases/download
get() { mkdir -p "models/$2"; curl -fsSL "$B/$1.tar.bz2" | tar xj --strip-components=1 -C "models/$2"; }
get audio-tagging-models/sherpa-onnx-zipformer-small-audio-tagging-2024-04-15 audio-tagging
get asr-models/sherpa-onnx-zipformer-vi-int8-2025-04-20 asr-vi
