"""Full pipeline (ffmpeg -> YuNet -> crop -> model) on raw GRID videos: WER + closed-vocabulary spotting."""
import glob, os, sys, time, zipfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lip

def wer(ref, hyp):
    r, h = ref.split(), hyp.split()
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        p, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (r[i - 1] != h[j - 1]))
    return d[len(h)], len(r)

lip.session(3)
z = zipfile.ZipFile("data/grid-align.zip")
al = {os.path.basename(n)[:-6]: n for n in z.namelist() if n.endswith(".align") and "MACOSX" not in n}
COLORS, CMDS = ["blue", "green", "red", "white"], ["bin", "lay", "place", "set"]
E = W = 0; ok_c = ok_m = n = 0; tt = vid = 0.0; faces = []
for f in sorted(glob.glob("data/grid/*.mpg")):
    if os.path.basename(f).startswith("._") or os.path.getsize(f) < 20000:
        continue
    key = os.path.basename(f)[:-4]
    ref = " ".join(l.split()[2] for l in z.read(al[key]).decode().split("\n") if l.strip() and l.split()[2] not in ("sil", "sp")).upper()
    t = time.time()
    r = lip.read_lips(f, COLORS + CMDS)
    tt += time.time() - t; vid += r["frames"] / 25; faces.append(r["face"])
    fr = lip.read_video(f); c, _ = lip.crops(fr, lip.keypoints(fr)); lp = lip.log_probs(lip.center88(c))
    col = lip.spot(lp, COLORS)[0][1]; cmd = lip.spot(lp, CMDS)[0][1]
    rw = ref.lower().split()
    ok_c += col == rw[1]; ok_m += cmd == rw[0]; n += 1
    e, w = wer(ref, r["text"]); E += e; W += w
    if n <= 8:
        print("REF:", ref, "| HYP:", r["text"], "| colour:", col, "| cmd:", cmd, "|", r["secs"])
print("clips %d  WER %.1f%%  colour 4-way %d/%d  command 4-way %d/%d  face found %.0f%%  pipeline %.2fx real time" % (
    n, 100 * E / W, ok_c, n, ok_m, n, 100 * sum(faces) / len(faces), tt / vid))
