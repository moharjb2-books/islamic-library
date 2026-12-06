#!/bin/bash
# usage: run_batch.sh <src-dir> <out-dir> [single-html-path]
# Builds streaming index + m3u + feed + offline split parts + index + zip from already-encoded audio.
set -e
SRC="$1"; OUT="$2"; SINGLE="${3:-}"
BASE="https://quran-videos.moharjb2.workers.dev/v/7a36cc6d4698e20e1cfecb66b9c425a0/series/"
ARGS=(--src "$SRC" --out "$OUT" --title "شرح أخصر المختصرات — الشيخ محمد باجابر" --author "الشيخ محمد باجابر"
      --base "$BASE" --bitrate 16k --map /downloads/akhsar-map.tsv --split 10 --zip /downloads/akhsar-series.zip)
[ -n "$SINGLE" ] && ARGS+=(--single "$SINGLE")
python3 /home/sandbox/islamic-library/quran-videos/standalone/make_series.py "${ARGS[@]}"
