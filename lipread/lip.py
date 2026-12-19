"""Lip reading on CPU: video -> mouth crops -> Auto-AVSR visual-only encoder (int8 ONNX) -> text.

Also: closed-vocabulary keyword spotting (drill names) by CTC scoring against the same log-probs.
Crop pipeline follows auto_avsr preparation/detectors/mediapipe (similarity transform of right eye,
left eye, nose tip, mouth centre onto the 20-words mean face, 96x96 mouth patch, gray, 88x88 centre),
with OpenCV's YuNet face detector standing in for MediaPipe BlazeFace (same four points).
"""
import json, os, subprocess, threading, time
import cv2
import numpy as np
import onnxruntime as ort

HERE = os.path.dirname(os.path.abspath(__file__))
M = os.path.join(HERE, "models")
REF = np.load(os.path.join(HERE, "ref", "20words_mean_face.npy"))
STABLE_REF = np.vstack([REF[36:42].mean(0), REF[42:48].mean(0), REF[31:36].mean(0), REF[48:68].mean(0)])
MEAN, STD = 0.421, 0.165

_lock = threading.Lock()
_sess = None
_tokens = None
_sp = None


def session(threads=None):
    global _sess, _tokens
    with _lock:
        if _sess is None:
            o = ort.SessionOptions()
            o.intra_op_num_threads = threads or int(os.environ.get("LIP_THREADS", "3"))
            o.inter_op_num_threads = 1
            _sess = ort.InferenceSession(os.path.join(M, "lipread_ctc.int8.onnx"), o, providers=["CPUExecutionProvider"])
            _tokens = json.load(open(os.path.join(M, "tokens.json")))
    return _sess


def tokens():
    session()
    return _tokens


def sp():
    global _sp
    if _sp is None:
        import sentencepiece
        _sp = sentencepiece.SentencePieceProcessor(model_file=os.path.join(M, "unigram5000.model"))
    return _sp


# ---------------------------------------------------------------- video + crops
def read_video(path, fps=25, max_w=640, max_s=20):
    """Decode any container to RGB frames at a constant 25 fps with ffmpeg."""
    pr = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation",
                         "-of", "json", path], capture_output=True, text=True, timeout=20)
    info = json.loads(pr.stdout or "{}").get("streams", [{}])[0]
    w, h = info.get("width"), info.get("height")
    if not w:
        raise ValueError("no video stream")
    # ffmpeg auto-rotates; work out output size after rotation
    rot = 0
    for sd in info.get("side_data_list", []) or []:
        rot = abs(int(sd.get("rotation", 0) or 0))
    if rot in (90, 270):
        w, h = h, w
    if w > max_w:
        h = int(round(h * max_w / w / 2)) * 2
        w = max_w
    cmd = ["ffmpeg", "-v", "error", "-i", path, "-t", str(max_s), "-an", "-vf", "fps=%d,scale=%d:%d" % (fps, w, h),
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=60).stdout
    n = len(raw) // (w * h * 3)
    return np.frombuffer(raw[: n * w * h * 3], np.uint8).reshape(n, h, w, 3)


_det = None


def detector(w, h):
    global _det
    if _det is None:
        _det = cv2.FaceDetectorYN.create(os.path.join(M, "face_detection_yunet_2023mar.onnx"), "", (w, h), 0.6, 0.3, 5)
    _det.setInputSize((w, h))
    return _det


def keypoints(frames):
    """Per frame: [image-left eye, image-right eye, nose tip, mouth centre] (like MediaPipe's 4 points), or None."""
    h, w = frames.shape[1:3]
    k = min(1.0, 320.0 / w)  # detect on a <=320 px wide copy (the crop itself uses full resolution)
    dw, dh = int(round(w * k)), int(round(h * k))
    det, out = detector(dw, dh), []
    for f in frames:
        g = cv2.cvtColor(f, cv2.COLOR_RGB2BGR)
        if k < 1.0:
            g = cv2.resize(g, (dw, dh), interpolation=cv2.INTER_AREA)
        _, faces = det.detect(g)
        if faces is None or len(faces) == 0:
            out.append(None)
            continue
        f0 = max(faces, key=lambda r: r[2] * r[3])  # biggest face = nearest speaker
        p = f0[4:14].reshape(5, 2) / k
        eyes = sorted([p[0], p[1]], key=lambda q: q[0])
        out.append(np.array([eyes[0], eyes[1], p[2], (p[3] + p[4]) / 2], np.float32))
    return out


def interpolate(lms):
    idx = [i for i, l in enumerate(lms) if l is not None]
    if not idx:
        return None
    for a, b in zip(idx, idx[1:]):
        for k in range(1, b - a):
            lms[a + k] = lms[a] + k / (b - a) * (lms[b] - lms[a])
    for i in range(idx[0]):
        lms[i] = lms[idx[0]]
    for i in range(idx[-1] + 1, len(lms)):
        lms[i] = lms[idx[-1]]
    return lms


def crops(frames, lms, margin=12, size=96):
    lms = interpolate(list(lms))
    if lms is None:
        return None, 0.0
    out = []
    for i, f in enumerate(frames):
        m = min(margin // 2, i, len(lms) - 1 - i)
        sm = np.mean([lms[x] for x in range(i - m, i + m + 1)], axis=0)
        sm = sm + lms[i].mean(0) - sm.mean(0)
        T = cv2.estimateAffinePartial2D(sm, STABLE_REF, method=cv2.LMEDS)[0]
        g = cv2.warpAffine(cv2.cvtColor(f, cv2.COLOR_RGB2GRAY), T, (256, 256), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
        c = sm[3] @ T[:, :2].T + T[:, 2]
        cx, cy = c
        y0 = int(round(np.clip(cy - size // 2, 0, 256))); x0 = int(round(np.clip(cx - size // 2, 0, 256)))
        p = g[y0:y0 + size, x0:x0 + size]
        if p.shape != (size, size):
            p = cv2.resize(p, (size, size))
        out.append(p)
    return np.array(out), 0.0


def center88(c):
    o = (c.shape[1] - 88) // 2
    return c[:, o:o + 88, o:o + 88]


# ---------------------------------------------------------------- model
def log_probs(mouth88):
    x = (mouth88.astype(np.float32) / 255.0 - MEAN) / STD
    return session().run(["log_probs"], {"video": x[None, None]})[0]


def greedy(lp):
    tk, ids, prev = tokens(), [], None
    for i in lp.argmax(-1):
        if i != prev and i not in (0, len(tk) - 1):
            ids.append(int(i))
        prev = i
    return "".join(tk[i] for i in ids).replace("▁", " ").strip()


def ctc_spot(lp, ids):
    """Best keyword-in-filler path score minus all-filler score (a log-likelihood ratio, <= ~0).
    Frames outside the keyword are 'filler' (scored by the best token at that frame); inside, a
    standard CTC path over blank-interleaved keyword tokens. Returns (llr_per_keyword_frame, start, end)."""
    T = lp.shape[0]
    best = lp.max(1)
    lab = [0]
    for t in ids:
        lab += [t, 0]
    S = len(lab)
    NEG = -1e30
    # alpha over states; filler-before is implicit by allowing start at any frame
    a = np.full(S, NEG)
    cum_best = np.concatenate([[0.0], np.cumsum(best)])
    top, top_s, top_e = NEG, 0, 0
    start = np.zeros(S, int)
    for t in range(T):
        e = lp[t, lab]
        na = np.full(S, NEG)
        ns = np.zeros(S, int)
        # enter keyword at frame t (states 0 or 1) after filler frames 0..t-1
        enter = cum_best[t]
        for s in range(S):
            cands = [(a[s], start[s])]
            if s >= 1:
                cands.append((a[s - 1], start[s - 1]))
            if s >= 2 and lab[s] != 0 and lab[s] != lab[s - 2]:
                cands.append((a[s - 2], start[s - 2]))
            if s <= 1:
                cands.append((enter, t))
            v, st = max(cands, key=lambda z: z[0])
            na[s], ns[s] = v + e[s], st
        a, start = na, ns
        for s in (S - 1, S - 2):
            # leave keyword after frame t: remaining frames are filler
            tot = a[s] + (cum_best[T] - cum_best[t + 1])
            if tot > top:
                top, top_s, top_e = tot, start[s], t + 1
    llr = top - cum_best[T]
    return llr / max(1, top_e - top_s), top_s, top_e


_index = None


def piece_ids(text):
    """Model token indices for a phrase (tokens.json is sorted, so map by piece string, not by spm id)."""
    global _index
    if _index is None:
        _index = {p: i for i, p in enumerate(tokens())}
    return [_index.get(p, 1) for p in sp().encode(text.strip().upper(), out_type=str)]


def spot(lp, phrases):
    """Score each phrase ('water break / water' entries: all aliases); return sorted [(score, name)]."""
    res = []
    for entry in phrases:
        name = entry.split("/")[0].strip()
        sc = max(ctc_spot(lp, piece_ids(a))[0] for a in entry.split("/") if a.strip())
        res.append((sc, name))
    return sorted(res, reverse=True)


def read_lips(path, drills=None):
    t0 = time.time()
    fr = read_video(path)
    t1 = time.time()
    lms = keypoints(fr)
    found = sum(l is not None for l in lms)
    if not found:
        return {"text": "", "face": 0.0, "frames": len(fr), "error": "no face found"}
    c, _ = crops(fr, lms)
    t2 = time.time()
    lp = log_probs(center88(c))
    t3 = time.time()
    out = {"text": greedy(lp), "face": found / len(fr), "frames": len(fr),
           "secs": {"decode": round(t1 - t0, 2), "face": round(t2 - t1, 2), "model": round(t3 - t2, 2)}}
    if drills:
        out["spot"] = [(round(float(s), 3), n) for s, n in spot(lp, drills)[:3]]
    return out
