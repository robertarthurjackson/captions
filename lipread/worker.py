"""Lip-reading worker for the captions server. One JSON request per stdin line, one JSON reply per stdout line.

Request:  {"path": "/tmp/clip.webm", "drills": ["passing / pass", ...], "mode": "drill" | "free"}
Reply:    {"text": "...", "drill": "passing" | "", "spot": [[score, name], ...], "face": 0.97, "secs": {...}}

mode "drill": the coach held the drill button, so a drill WAS said: pick the best one unless it is hopeless.
mode "free":  continuous lip reading: only report a drill when it is clearly there (strict threshold + margin).
Thresholds from calib.py on GRID (frontal studio video): -0.3 gave 78% hits at 3.4% false alarms per word.
"""
import json, os, sys, time, traceback
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lip

FREE_MIN, FREE_MARGIN = -0.25, 0.25
DRILL_MIN = -1.2


def handle(req):
    drills = [d for d in (req.get("drills") or []) if isinstance(d, str) and d.strip()][:40]
    r = lip.read_lips(req["path"], drills or None)
    r["drill"] = ""
    sp = r.get("spot") or []
    if sp:
        best = sp[0]
        second = sp[1][0] if len(sp) > 1 else -9
        if req.get("mode") == "drill":
            if best[0] > DRILL_MIN:
                r["drill"] = best[1]
        elif best[0] > FREE_MIN and best[0] - second >= FREE_MARGIN:
            r["drill"] = best[1]
    return r


def main():
    lip.session()  # load the model once (about 1 GB RAM)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        try:
            t = time.time()
            out = handle(json.loads(line))
            out["total"] = round(time.time() - t, 2)
        except Exception as e:
            out = {"error": str(e)[:200], "trace": traceback.format_exc()[-400:]}
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
