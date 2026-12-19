#!/usr/bin/env python3
"""Live captions: static PWA + tiny relay (rooms, publish over POST, receive over SSE). Stdlib only.

Usage: server.py [port]   (default 8099)

API
  POST /api/room                  {code?, token?, drills?}  -> {code, token, state}
        No code: make a new room. With code+token: re-claim it (for example after a
        server restart wiped memory) so the watcher's link keeps working.
  POST /api/room/<CODE>/pub       {token, type, ...}         -> {ok, seq}
        type: interim {text} | final {text} | drill {drill} | drills {drills} | clear
  GET  /api/room/<CODE>           -> {state}   (404 if unknown)
  GET  /api/room/<CODE>/events    SSE: "state" snapshot on connect, then "msg" events,
                                  ": ping" comments every 15 s. Waits if the room is unknown.
  GET  /api/room/<CODE>/poll?after=SEQ  long-poll fallback: {state} or {msgs, seq}, waits up to 25 s
  POST /api/room/<CODE>/lips?token=T&mode=drill|free   body: short video clip -> lip-read text + drill
  POST /api/room/<CODE>/reply     {text, cid?}  (no token: sent by her phone) -> {ok}
        Text must be one of the room's reply list; max 200 chars; 1 per second per room (429).
  GET  /api/room/<CODE>/replies?token=T&after=SEQ  coach long-poll (up to 25 s): {replies:[{seq,text,t,age}], seq}
        The last 20 replies are kept, so a coach that reconnects still gets the latest ones.
  GET  /w/<CODE>                  302 -> /#/watch/<CODE>   (the QR / short link)
Rooms live in memory and expire after 12 h without activity.
"""
import collections, json, mimetypes, os, queue, re, secrets, subprocess, sys, tempfile, threading, time
from urllib.parse import unquote
from urllib.parse import parse_qs, urlsplit
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "site")
ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"  # no 0/O, 1/I/L
CODE_RE = r"[A-Z2-9]{4,5}"
MAX_ROOMS, MAX_TEXT, MAX_LINES, MAX_DRILLS, MAX_SUBS = 300, 600, 30, 40, 20
MAX_REPLY, REPLY_GAP, KEEP_REPLIES = 200, 1.0, 20
DEFAULT_REPLIES = ["✅ Yes", "❌ No", "🔁 Again?", "✋ Break", "💧 Water", "🤕 Hurt", "🏁 Done", "👍"]
ROOM_TTL = 12 * 3600
PING = 15

HERE = os.path.dirname(os.path.abspath(__file__))
LIP_PY = os.path.join(HERE, "lipread", ".venv", "bin", "python")
LIP_IDLE = 600  # stop the lip worker (and free its ~1 GB) after 10 idle minutes
MAX_CLIP = 12_000_000


class Lips:
    """One lip-reading worker process (lipread/worker.py), started on first use, one clip at a time."""
    def __init__(self):
        self.p, self.lock, self.used, self.waiting = None, threading.Lock(), 0.0, 0
        threading.Thread(target=self._reaper, daemon=True).start()

    def available(self):
        return os.path.exists(LIP_PY) and os.path.exists(os.path.join(HERE, "lipread", "models", "lipread_ctc.int8.onnx"))

    def _start(self):
        self.p = subprocess.Popen([LIP_PY, os.path.join(HERE, "lipread", "worker.py")], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
        if "ready" not in (self.p.stdout.readline() or ""):
            self.p.kill(); self.p = None
            raise RuntimeError("lip worker failed to start")

    def read(self, path, drills, mode):
        with self.lock:
            self.used = time.time()
            if self.p is None or self.p.poll() is not None:
                self._start()
            self.p.stdin.write(json.dumps({"path": path, "drills": drills, "mode": mode}) + "\n")
            line = self.p.stdout.readline()
            self.used = time.time()
            if not line:
                self.p = None
                raise RuntimeError("lip worker died")
            return json.loads(line)

    def _reaper(self):
        while True:
            time.sleep(30)
            if self.p is not None and time.time() - self.used > LIP_IDLE and self.lock.acquire(blocking=False):
                try:
                    self.p.stdin.close(); self.p.wait(10)
                except Exception:
                    self.p.kill()
                self.p = None
                self.lock.release()


lips = Lips()
lock = threading.Lock()
changed = threading.Condition(lock)  # long-pollers wait on this
rooms = {}  # code -> dict(token, drills, drill, lines, interim, seq, subs:set(queue), touched)


def new_room(token=None):
    return {"token": token, "drills": [], "drill": "", "lines": [], "interim": "", "seq": 0,
            "subs": set(), "log": collections.deque(maxlen=300), "polls": 0, "touched": time.time(),
            "replies": [], "rlog": collections.deque(maxlen=KEEP_REPLIES), "rseq": 0, "rlast": 0.0}


def watchers(r):
    return len(r["subs"]) + len(r.get("pollers", {}))


def snapshot(r):
    return {"drills": r["drills"], "drill": r["drill"], "lines": r["lines"][-MAX_LINES:],
            "interim": r["interim"], "replies": r["replies"], "seq": r["seq"], "live": r["token"] is not None}


def broadcast(r, msg):
    r["seq"] += 1
    msg["seq"] = r["seq"]
    r["log"].append(msg)
    changed.notify_all()
    for q in list(r["subs"]):
        try:
            q.put_nowait(("msg", msg))
        except queue.Full:
            pass


def clean_drills(v):
    out = []
    for d in (v or [])[:MAX_DRILLS]:
        if isinstance(d, str) and d.strip():
            out.append(d.strip()[:80])
    return out


def reaper():
    while True:
        time.sleep(300)
        now = time.time()
        with lock:
            for c in [c for c, r in rooms.items() if not r["subs"] and not r["polls"] and now - r["touched"] > ROOM_TTL]:
                del rooms[c]


class H(BaseHTTPRequestHandler):
    server_version = "Captions"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *a):
        if any(x in (self.path or "") for x in ("/events", "/pub", "/poll", "/lips", "/reply", "/replies")):
            return  # too chatty
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % a))

    def send_json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 32_000:
            raise ValueError("too large")
        v = json.loads(self.rfile.read(n) or b"{}")
        if not isinstance(v, dict):
            raise ValueError("expected an object")
        return v

    # ---- API -------------------------------------------------------------
    def create(self):
        b = self.body()
        code, token = str(b.get("code") or "").upper(), str(b.get("token") or "")
        drills = clean_drills(b.get("drills"))
        replies = clean_drills(b.get("replies"))
        with lock:
            if code and token and re.fullmatch(CODE_RE, code):
                r = rooms.get(code)
                if r is None or r["token"] in (None, token):  # re-claim own (or empty) room
                    if r is None:
                        if len(rooms) >= MAX_ROOMS:
                            return self.send_json({"error": "server full"}, 503)
                        r = rooms[code] = new_room()
                    r["token"] = token
                    if drills:
                        r["drills"] = drills
                    if replies:
                        r["replies"] = replies
                    r["touched"] = time.time()
                    broadcast(r, {"type": "state", "state": snapshot(r)})
                    return self.send_json({"code": code, "token": token, "state": snapshot(r)})
            if len(rooms) >= MAX_ROOMS:
                return self.send_json({"error": "server full"}, 503)
            while True:
                code = "".join(secrets.choice(ALPHABET) for _ in range(4))
                if code not in rooms:
                    break
            token = secrets.token_urlsafe(18)
            r = rooms[code] = new_room(token)
            r["drills"] = drills
            r["replies"] = replies
            return self.send_json({"code": code, "token": token, "state": snapshot(r)}, 201)

    def publish(self, code):
        b = self.body()
        with lock:
            r = rooms.get(code)
            if r is None or r["token"] is None:
                return self.send_json({"error": "no such room"}, 404)
            if not secrets.compare_digest(str(b.get("token") or ""), r["token"]):
                return self.send_json({"error": "wrong token"}, 403)
            t = b.get("type")
            r["touched"] = time.time()
            if t in ("interim", "final"):
                text = str(b.get("text") or "")[:MAX_TEXT]
                if t == "final":
                    r["interim"] = ""
                    if text.strip():
                        r["lines"] = (r["lines"] + [text.strip()])[-MAX_LINES:]
                    else:
                        return self.send_json({"ok": True, "seq": r["seq"], "watchers": watchers(r)})
                else:
                    r["interim"] = text
                broadcast(r, {"type": t, "text": text})
            elif t == "drill":
                r["drill"] = str(b.get("drill") or "")[:80]
                broadcast(r, {"type": "drill", "drill": r["drill"]})
            elif t == "drills":
                r["drills"] = clean_drills(b.get("drills"))
                broadcast(r, {"type": "drills", "drills": r["drills"]})
            elif t == "replies":
                r["replies"] = clean_drills(b.get("replies"))
                broadcast(r, {"type": "replies", "replies": r["replies"]})
            elif t == "clear":
                r["lines"], r["interim"] = [], ""
                broadcast(r, {"type": "clear"})
            else:
                return self.send_json({"error": "bad type"}, 400)
            return self.send_json({"ok": True, "seq": r["seq"], "watchers": watchers(r)})

    def reply(self, code):
        """Watcher -> coach. No token (her phone has none): the room must be live, the text must be one of the
        room's reply buttons, and a room accepts at most one reply per second."""
        b = self.body()
        text = b.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_REPLY:
            return self.send_json({"error": "bad reply"}, 400)
        with lock:
            r = rooms.get(code)
            if r is None or r["token"] is None:
                return self.send_json({"error": "no such room"}, 404)
            if text not in (r["replies"] or DEFAULT_REPLIES):
                return self.send_json({"error": "not one of the reply buttons"}, 400)
            now = time.time()
            if now - r["rlast"] < REPLY_GAP:
                return self.send_json({"error": "too fast"}, 429)
            r["rlast"] = r["touched"] = now
            r["rseq"] += 1
            r["rlog"].append({"seq": r["rseq"], "text": text, "t": int(now * 1000)})
            changed.notify_all()
            return self.send_json({"ok": True, "seq": r["rseq"]})

    def replies(self, code):
        """Coach long-poll: GET .../replies?token=T&after=SEQ (-1 = the recent ones). Needs the room token."""
        qs = parse_qs(urlsplit(self.path).query)
        try:
            after = int(qs.get("after", ["-1"])[0])
        except ValueError:
            after = -1
        end = time.time() + 25
        with lock:
            r = rooms.get(code)
            if r is None or r["token"] is None or not secrets.compare_digest(qs.get("token", [""])[0], r["token"]):
                return self.send_json({"error": "no such room or wrong token"}, 403)
            if after > r["rseq"]:  # server restarted since: start over
                after = -1
            while r["rseq"] <= after and time.time() < end:
                changed.wait(end - time.time())
            r["touched"] = time.time()
            now = int(time.time() * 1000)
            out = [dict(m, age=now - m["t"]) for m in r["rlog"] if m["seq"] > after]
            return self.send_json({"replies": out, "seq": r["rseq"]})

    def events(self, code):
        q = queue.Queue(maxsize=500)
        with lock:
            r = rooms.get(code)
            if r is None:  # watcher may arrive first (or after a restart): wait for the coach
                if len(rooms) >= MAX_ROOMS:
                    return self.send_json({"error": "server full"}, 503)
                r = rooms[code] = new_room()
            if len(r["subs"]) >= MAX_SUBS:
                return self.send_json({"error": "too many watchers"}, 503)
            r["subs"].add(q)
            first = snapshot(r)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store, no-transform")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.chunk(b"retry: 2000\n" + sse("state", first))
            while True:
                try:
                    kind, msg = q.get(timeout=PING)
                    if msg.get("type") == "state":
                        data = sse("state", msg["state"])
                    else:
                        data = sse("msg", msg)
                except queue.Empty:
                    data = b": ping\n\n"
                self.chunk(data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with lock:
                r["subs"].discard(q)
                r["touched"] = time.time()
            self.close_connection = True

    def poll(self, code):
        """Long-poll fallback for proxies that buffer SSE (Cloudflare quick tunnels do).
        GET /api/room/CODE/poll?after=SEQ[&id=CLIENTID]  -> {state} or {msgs, seq} (waits up to 25 s)."""
        qs = parse_qs(urlsplit(self.path).query)
        try:
            after = int(qs.get("after", ["-1"])[0])
        except ValueError:
            after = -1
        cid = (qs.get("id", [""])[0] or self.client_address[0])[:40]
        end = time.time() + 25
        with lock:
            r = rooms.get(code)
            if r is None:
                if len(rooms) >= MAX_ROOMS:
                    return self.send_json({"error": "server full"}, 503)
                r = rooms[code] = new_room()
            r.setdefault("pollers", {})[cid] = time.time()
            r["pollers"] = {k: v for k, v in r["pollers"].items() if time.time() - v < 40}
            oldest = r["log"][0]["seq"] if r["log"] else r["seq"] + 1
            if after < 0 or after > r["seq"] or after < oldest - 1:
                return self.send_json({"state": snapshot(r)})
            r["polls"] += 1
            try:
                while r["seq"] <= after and time.time() < end:
                    changed.wait(end - time.time())
            finally:
                r["polls"] -= 1
            r["touched"] = time.time()
            msgs = [m for m in r["log"] if m["seq"] > after]
            return self.send_json({"msgs": msgs, "seq": r["seq"]})

    def lipread(self, code):
        """POST /api/room/CODE/lips?token=T&mode=drill|free, body = a short video clip (webm/mp4),
        header X-Drills = URI-encoded JSON list of drill entries. Returns the worker's JSON."""
        qs = parse_qs(urlsplit(self.path).query)
        with lock:
            r = rooms.get(code)
            if r is None or r["token"] is None or not secrets.compare_digest(qs.get("token", [""])[0], r["token"]):
                return self.send_json({"error": "no such room or wrong token"}, 403)
        if not lips.available():
            return self.send_json({"error": "lip reading is not installed on this server"}, 501)
        n = int(self.headers.get("Content-Length") or 0)
        if not 0 < n <= MAX_CLIP:
            return self.send_json({"error": "clip missing or too large"}, 413)
        data = self.rfile.read(n)
        if lips.waiting >= 2:  # stale clips are useless: tell the phone to skip this one
            return self.send_json({"error": "busy", "busy": True}, 429)
        try:
            drills = json.loads(unquote(self.headers.get("X-Drills") or "[]"))
        except ValueError:
            drills = []
        mode = "drill" if qs.get("mode", [""])[0] == "drill" else "free"
        fd, path = tempfile.mkstemp(suffix=".clip")
        try:
            os.write(fd, data); os.close(fd)
            lips.waiting += 1
            try:
                out = lips.read(path, drills if isinstance(drills, list) else [], mode)
            finally:
                lips.waiting -= 1
            out.pop("trace", None)
            return self.send_json(out)
        except Exception as e:
            return self.send_json({"error": str(e)[:200]}, 500)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def chunk(self, data):
        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
        self.wfile.flush()

    def api(self, method):
        p = self.path.split("?")[0].rstrip("/")
        try:
            if p == "/api/room" and method == "POST":
                return self.create()
            m = re.fullmatch(r"/api/room/(%s)(/pub|/events|/poll|/lips|/reply|/replies)?" % CODE_RE, p, re.I)
            if not m:
                return self.send_json({"error": "not found"}, 404)
            code, sub = m.group(1).upper(), m.group(2)
            if sub == "/pub" and method == "POST":
                return self.publish(code)
            if sub == "/reply" and method == "POST":
                return self.reply(code)
            if sub == "/replies" and method == "GET":
                return self.replies(code)
            if sub == "/events" and method == "GET":
                return self.events(code)
            if sub == "/lips" and method == "POST":
                return self.lipread(code)
            if sub == "/poll" and method == "GET":
                return self.poll(code)
            if sub is None and method == "GET":
                with lock:
                    r = rooms.get(code)
                    if r is None or r["token"] is None:
                        return self.send_json({"error": "no such room"}, 404)
                    return self.send_json({"code": code, "state": snapshot(r)})
            self.send_json({"error": "method not allowed"}, 405)
        except (ValueError, json.JSONDecodeError) as e:
            self.send_json({"error": str(e)}, 400)

    # ---- static ----------------------------------------------------------
    def static(self, head=False):
        p = self.path.split("?")[0]
        m = re.fullmatch(r"/w/(%s)/?" % CODE_RE, p, re.I)
        if m:
            self.send_response(302)
            self.send_header("Location", "/#/watch/" + m.group(1).upper())
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if p == "/":
            p = "/index.html"
        elif p.rstrip("/") == "/help":
            p = "/help.html"
        f =os.path.realpath(os.path.join(ROOT, p.lstrip("/")))
        if not f.startswith(ROOT + os.sep) or not os.path.isfile(f):
            b = b"not found"
            self.send_response(404)
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            if not head:
                self.wfile.write(b)
            return
        data = open(f, "rb").read()
        ctype = mimetypes.guess_type(f)[0] or "application/octet-stream"
        if f.endswith(".webmanifest"):
            ctype = "application/manifest+json"
        if f.endswith((".html", ".js", ".css", ".json", ".webmanifest", ".svg")):
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        if f.endswith("sw.js"):
            self.send_header("Service-Worker-Allowed", "/")
        self.end_headers()
        if not head:
            self.wfile.write(data)

    def do_GET(self):
        self.api("GET") if self.path.startswith("/api/") else self.static()

    def do_HEAD(self):
        self.static(True)

    def do_POST(self):
        self.api("POST")


def sse(event, obj):
    return ("event: %s\ndata: %s\n\n" % (event, json.dumps(obj))).encode()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8099
    threading.Thread(target=reaper, daemon=True).start()
    print("Live captions on :%d" % port, flush=True)
    Server(("0.0.0.0", port), H).serve_forever()
