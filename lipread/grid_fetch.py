"""Pull a few GRID clips (CC BY 4.0, Zenodo 3625687) out of a speaker zip with HTTP range reads."""
import io, sys, zipfile, urllib.request, os, random
URL = "https://zenodo.org/api/records/3625687/files/%s.zip/content" % (sys.argv[1] if len(sys.argv) > 1 else "s3")
N = int(sys.argv[2]) if len(sys.argv) > 2 else 30
class HttpFile(io.RawIOBase):
    def __init__(s, url):
        r = urllib.request.urlopen(urllib.request.Request(url, method="HEAD")); s.url = r.geturl(); s.size = int(r.headers["Content-Length"]); s.pos = 0
    def seekable(s): return True
    def readable(s): return True
    def tell(s): return s.pos
    def seek(s, o, wh=0): s.pos = o if wh == 0 else s.pos + o if wh == 1 else s.size + o; return s.pos
    def read(s, n=-1):
        if n < 0: n = s.size - s.pos
        if n == 0 or s.pos >= s.size: return b""
        end = min(s.size, s.pos + n) - 1
        d = urllib.request.urlopen(urllib.request.Request(s.url, headers={"Range": "bytes=%d-%d" % (s.pos, end)})).read()
        s.pos += len(d); return d
    def readinto(s, b): d = s.read(len(b)); b[:len(d)] = d; return len(d)
z = zipfile.ZipFile(io.BufferedReader(HttpFile(URL), 1 << 20))
names = [n for n in z.namelist() if n.endswith((".mpg", ".mp4", ".avi")) and "MACOSX" not in n]
print(len(names), names[:3])
random.seed(int(os.environ.get("SEED", "1"))); pick = random.sample(names, N)
os.makedirs("data/grid", exist_ok=True)
for n in pick:
    open("data/grid/" + os.path.basename(n), "wb").write(z.read(n))
print("saved", len(pick))
