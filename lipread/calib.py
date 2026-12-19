"""Spotting threshold: scores of words actually said vs words not said, on GRID clips (8 candidate words)."""
import glob, os, sys, zipfile
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lip
lip.session(3)
z = zipfile.ZipFile("data/grid-align.zip")
al = {os.path.basename(n)[:-6]: n for n in z.namelist() if n.endswith(".align") and "MACOSX" not in n}
WORDS = ["blue", "green", "red", "white", "bin", "lay", "place", "set", "again", "please", "now", "soon"]
pos, neg, top1 = [], [], []
for f in sorted(glob.glob("data/grid/*.mpg")):
    if os.path.basename(f).startswith("._") or os.path.getsize(f) < 20000:
        continue
    ref = [l.split()[2] for l in z.read(al[os.path.basename(f)[:-4]]).decode().split("\n") if l.strip()]
    fr = lip.read_video(f); c, _ = lip.crops(fr, lip.keypoints(fr)); lp = lip.log_probs(lip.center88(c))
    sc = dict((n, s) for s, n in lip.spot(lp, WORDS))
    for w in WORDS:
        (pos if w in ref else neg).append(sc[w])
pos, neg = np.array(pos), np.array(neg)
print("said: n=%d median %.3f p10 %.3f | not said: n=%d median %.3f p95 %.3f p99 %.3f" % (len(pos), np.median(pos), np.percentile(pos, 10), len(neg), np.median(neg), np.percentile(neg, 95), np.percentile(neg, 99)))
for th in (-0.3, -0.5, -0.8, -1.0, -1.5, -2.0):
    print("threshold %.1f: hit %.0f%%  false alarm %.1f%%" % (th, 100 * (pos > th).mean(), 100 * (neg > th).mean()))
