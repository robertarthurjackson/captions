"""Model-only check on LRS3 test clips (pre-cropped 96x96 mouths): WER + CPU speed.  Usage: eval_lrs3.py N THREADS"""
import sys, time
import numpy as np, pyarrow.parquet as pq
sys.path.insert(0, __import__("os").path.dirname(__file__))
import lip

N = int(sys.argv[1]) if len(sys.argv) > 1 else 40
lip.session(int(sys.argv[2]) if len(sys.argv) > 2 else 3)


def wer(ref, hyp):
    r, h = ref.split(), hyp.split()
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        p, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (r[i - 1] != h[j - 1]))
    return d[len(h)], len(r)


f = pq.ParquetFile(__import__("os").path.join(__import__("os").path.dirname(__file__), "data", "lrs3-test-0.parquet"))
errs = words = 0
secs = vid = 0.0
n = 0
for batch in f.iter_batches(batch_size=8, columns=["video", "label"]):
    for v, lab in zip(batch.column("video").to_pylist(), batch.column("label").to_pylist()):
        a = np.array(v, np.uint8)
        if a.ndim == 4:
            a = a[..., 0]
        t = time.time()
        hyp = lip.greedy(lip.log_probs(lip.center88(a) if a.shape[1] > 88 else a))
        secs += time.time() - t
        vid += len(a) / 25
        e, w = wer(lab.upper(), hyp)
        errs += e; words += w; n += 1
        if n <= 6:
            print("REF:", lab.upper(), "\nHYP:", hyp)
        if n >= N:
            break
    if n >= N:
        break
print("clips %d  WER %.1f%%  video %.0fs  model time %.1fs  (%.2fx real time)  shape %s" % (n, 100 * errs / words, vid, secs, secs / vid, a.shape))
