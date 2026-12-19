# lipread: lip reading on CPU

`lip.py` takes a video clip and runs it through ffmpeg at 25 fps, OpenCV YuNet face keypoints and the
auto_avsr mouth crop (similarity transform onto the 20-words mean face, 96 to 88 px gray). The crops go
into Auto-AVSR's visual-only encoder (LRS3_V_WER19.1, int8 ONNX by eschmechel on Hugging Face), which
gives a greedy CTC transcript. A CTC keyword spotter scores each drill name against the same output,
with filler frames on either side of the keyword. `worker.py` is the JSON-lines process the captions
server calls.

Setup: `./setup.sh`. Weights and data are gitignored.

## Measurements (2026-12-19, this server: 4 cores, no GPU, 3 onnxruntime threads)

| Test | Result |
|---|---|
| `eval_lrs3.py 40`: LRS3 test, model only (pre-cropped mouths) | 40.5% WER; 0.19x real time; ~1.1 GB peak RSS incl. data loading |
| `eval_grid.py`: 52 raw GRID videos (speaker s3, CC BY 4.0), full pipeline | 40.7% WER; face found 100%; 0.65x real time |
| Same, closed vocabulary of 4 (colour word) | 50/52 correct |
| Same, closed vocabulary of 4 (command word) | 45/52 correct |
| `calib.py`: spotting threshold, 12 words x 52 clips | at -0.3: 78% hits, 3.4% false alarms; at -0.8: 95% / 25% |
| Server endpoint, 3 s clip, webm or mp4, via the HTTPS tunnel | 1.1-2.2 s; worker RSS ~620 MB |

The model card reports 28.5% WER on 100 LRS3 clips. Our 40-clip sample is smaller and harder. The
published 19.1% uses beam search plus a language model, which is not in this export.

## Licences

- Auto-AVSR code and the crop reference (`ref/`): Apache-2.0.
- Weights: LRS3-derived, research and non-commercial only.
- GRID test clips: CC BY 4.0 (Cooke et al.).
- YuNet: MIT (OpenCV zoo).
