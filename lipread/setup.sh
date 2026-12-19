#!/bin/sh
# Recreates the lip-reading venv and downloads the models (about 210 MB). No root needed.
set -e
cd "$(dirname "$0")"
[ -x .venv/bin/pip ] || { python3 -m venv --without-pip .venv; curl -sS https://bootstrap.pypa.io/get-pip.py | .venv/bin/python - -q; }
.venv/bin/pip install -q onnxruntime opencv-python-headless numpy sentencepiece
mkdir -p models
H=https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/resolve/main
[ -s models/lipread_ctc.int8.onnx ] || curl -sSfL -o models/lipread_ctc.int8.onnx $H/lipread_ctc.int8.onnx
[ -s models/tokens.json ] || curl -sSfL -o models/tokens.json $H/tokens.json
[ -s models/unigram5000.model ] || curl -sSfL -o models/unigram5000.model https://raw.githubusercontent.com/mpc001/auto_avsr/main/spm/unigram/unigram5000.model
[ -s models/face_detection_yunet_2023mar.onnx ] || curl -sSfL -o models/face_detection_yunet_2023mar.onnx https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx
echo "lip reading ready"
