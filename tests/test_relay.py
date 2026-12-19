#!/usr/bin/env python3
"""End-to-end relay test (stdlib only).  Usage: python3 tests/test_relay.py [base_url]
Coach makes a room, a watcher subscribes over SSE, captions/drills arrive in order,
a second watcher connecting later gets the snapshot, a dropped watcher reconnects and
catches up, wrong tokens are refused, and a lost room is re-claimed with the same code."""
import json, queue, sys, threading, time, urllib.request, urllib.error

BASE = ([a for a in sys.argv[1:] if not a.startswith("--")] or [None])[0] or ("http://127.0.0.1:8099")
BASE = (BASE if BASE else "http://127.0.0.1:8099").rstrip("/")
UA = {"User-Agent": "captions-test/1"}


def post(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers=dict(UA, **{"Content-Type": "application/json"}))
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


class Watcher:
    def __init__(self, code):
        self.q, self.resp = queue.Queue(), None
        threading.Thread(target=self.run, args=(code,), daemon=True).start()

    def run(self, code):
        req = urllib.request.Request(BASE + "/api/room/%s/events" % code, headers=dict(UA, Accept="text/event-stream"))
        try:
            self.resp = urllib.request.urlopen(req, timeout=60)
            ev = None
            for raw in self.resp:
                line = raw.decode().rstrip("\n")
                if line.startswith("event: "):
                    ev = line[7:]
                elif line.startswith("data: "):
                    self.q.put((ev, json.loads(line[6:])))
        except Exception as e:
            self.q.put(("closed", str(e)))

    def next(self, want=None, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            try:
                ev, d = self.q.get(timeout=end - time.time())
            except queue.Empty:
                break
            if want is None or ev == want or (ev == "msg" and d.get("type") == want):
                return ev, d
        raise AssertionError("timed out waiting for %s" % want)

    def close(self):
        try:
            self.resp.fp.raw._sock.close()
        except Exception:
            try:
                self.resp.close()
            except Exception:
                pass


def ok(cond, what):
    print(("PASS " if cond else "FAIL ") + what)
    if not cond:
        sys.exit(1)


def get(path, timeout=40):
    with urllib.request.urlopen(urllib.request.Request(BASE + path, headers=UA), timeout=timeout) as r:
        return json.loads(r.read())


ONLY_POLL = "--poll" in sys.argv
t0 = time.time()
if ONLY_POLL:
    s, room = post("/api/room", {"drills": ["passing", "water break"]})
    code, tok = room["code"], room["token"]
    ok(s == 201, "create room -> %s" % code)
    d = get("/api/room/%s/poll?after=-1&id=t1" % code)
    ok("state" in d and d["state"]["drills"] == ["passing", "water break"], "long-poll snapshot")
    seq = d["state"]["seq"]
    res = {}
    th = threading.Thread(target=lambda: res.update(get("/api/room/%s/poll?after=%d&id=t1" % (code, seq))))
    th.start(); time.sleep(1.0)
    t1 = time.time()
    s, r = post("/api/room/%s/pub" % code, {"token": tok, "type": "final", "text": "Go get water"})
    ok(r["watchers"] >= 1, "server counts the long-poller as watching")
    post("/api/room/%s/pub" % code, {"token": tok, "type": "drill", "drill": "water break"})
    th.join(30)
    ok(res.get("msgs") and res["msgs"][0]["text"] == "Go get water", "long-poll wakes with the caption (%.0f ms)" % ((time.time() - t1) * 1000))
    d = get("/api/room/%s/poll?after=%d&id=t1" % (code, res["msgs"][0]["seq"]))
    ok(d["msgs"][-1].get("drill") == "water break", "next poll gets the drill")
    d = get("/api/room/%s/poll?after=999999&id=t1" % code)
    ok("state" in d and d["state"]["drill"] == "water break", "stale seq (server restarted) gets a fresh snapshot")
    print("poll tests passed in %.1fs against %s" % (time.time() - t0, BASE))
    sys.exit(0)
s, room = post("/api/room", {"drills": ["passing", "dribbling", "water break"]})
ok(s == 201 and len(room["code"]) == 4, "create room -> %s" % room.get("code"))
code, tok = room["code"], room["token"]

w = Watcher(code)
ev, st = w.next("state")
ok(st["live"] and st["drills"] == ["passing", "dribbling", "water break"], "watcher gets snapshot with drills")

t1 = time.time()
post("/api/room/%s/pub" % code, {"token": tok, "type": "interim", "text": "okay everyone line up for"})
ev, m = w.next("interim")
ok(m["text"] == "okay everyone line up for", "interim arrives (%.0f ms)" % ((time.time() - t1) * 1000))
s, r = post("/api/room/%s/pub" % code, {"token": tok, "type": "final", "text": "Okay everyone line up for passing"})
ok(s == 200 and r["watchers"] == 1, "publish final, server counts 1 watcher")
ev, m = w.next("final")
ok(m["text"] == "Okay everyone line up for passing", "final arrives")
post("/api/room/%s/pub" % code, {"token": tok, "type": "drill", "drill": "passing"})
ev, m = w.next("drill")
ok(m["drill"] == "passing", "drill arrives")

s, _ = post("/api/room/%s/pub" % code, {"token": "wrong", "type": "final", "text": "spoof"})
ok(s == 403, "wrong token refused")

# reconnect: drop the watcher, publish while it is gone, reconnect and catch up from the snapshot
w.close()
time.sleep(0.5)
post("/api/room/%s/pub" % code, {"token": tok, "type": "final", "text": "Now dribbling to the cone"})
post("/api/room/%s/pub" % code, {"token": tok, "type": "drill", "drill": "dribbling"})
w2 = Watcher(code)
ev, st = w2.next("state")
ok(st["drill"] == "dribbling" and st["lines"][-1] == "Now dribbling to the cone", "reconnected watcher catches up (drill + last line)")

# watcher waiting on an unknown code, coach re-claims it (as after a server restart wiping memory)
lost = "ZZ%02d" % (int(time.time()) % 100)
lost = lost.replace("0", "2").replace("1", "3")
w3 = Watcher(lost)
ev, st = w3.next("state")
ok(st["live"] is False, "watcher on unclaimed code waits (live=false)")
s, r = post("/api/room", {"code": lost, "token": "coach-token-xyz", "drills": ["shooting"]})
ok(s == 200 and r["code"] == lost, "coach re-claims the same code")
ev, st = w3.next("state")
ok(st["live"] is True and st["drills"] == ["shooting"], "waiting watcher sees the room go live")
s, r = post("/api/room", {"code": lost, "token": "someone-else"})
ok(r["code"] != lost, "another token cannot take a live code (gets a new one)")

# her replies: watcher -> coach, no token, text must be on the room's list, rate limited
s, r = post("/api/room/%s/pub" % code, {"token": tok, "type": "replies", "replies": ["\u2705 Yes", "\u274c No", "\U0001f4a7 Water"]})
ev, m = w2.next("replies")
ok(m["replies"] == ["\u2705 Yes", "\u274c No", "\U0001f4a7 Water"], "coach edits the reply list; it reaches the watcher")
s, r = post("/api/room/%s/reply" % code, {"text": "\u2705 Yes"})
ok(s == 200 and r["ok"], "watcher posts a reply with no token")
d = get("/api/room/%s/replies?token=%s&after=-1" % (code, tok))
ok(len(d["replies"]) == 1 and d["replies"][0]["text"] == "\u2705 Yes" and d["replies"][0]["age"] < 5000, "coach gets the reply (recent list, with age)")
s, r = post("/api/room/%s/reply" % code, {"text": "\u274c No"})
ok(s == 429, "second reply within 1 s is rate limited")
time.sleep(1.1)
s, r = post("/api/room/%s/reply" % code, {"text": "I am the coach, give everyone a break"})
ok(s == 400, "text that is not on the room's list is refused")
s, r = post("/api/room/%s/reply" % code, {"text": "\u2705 Yes" + "x" * 300})
ok(s == 400, "over 200 characters refused")
s, r = post("/api/room/ZZZZ/reply", {"text": "\u2705 Yes"})
ok(s == 404, "reply to an unknown room refused")
s, _ = post("/api/room/%s/reply" % code, {"text": "\U0001f4a7 Water"})
ok(s == 200, "next reply accepted after the gap")
# long-poll: the coach waits, then wakes with the new reply; a coach that was away gets the missed ones
last = d["seq"]
res = {}
th = threading.Thread(target=lambda: res.update(get("/api/room/%s/replies?token=%s&after=%d" % (code, tok, last + 1))))
th.start(); time.sleep(1.1)
post("/api/room/%s/reply" % code, {"text": "\u274c No"})
th.join(30)
ok(res.get("replies") and res["replies"][-1]["text"] == "\u274c No", "coach long-poll wakes with the next reply")
d2 = get("/api/room/%s/replies?token=%s&after=%d" % (code, tok, last))
ok([m["text"] for m in d2["replies"]] == ["\U0001f4a7 Water", "\u274c No"], "a coach that reconnects gets every reply it missed")
d3 = get("/api/room/%s/replies?token=%s&after=-1" % (code, tok))
ok(d3["replies"][-1]["text"] == "\u274c No", "fresh coach load sees the latest reply")
try:
    get("/api/room/%s/replies?token=wrong&after=-1" % code, 5); ok(False, "replies need the room token")
except urllib.error.HTTPError as e:
    ok(e.code == 403, "reading replies needs the room token (403 otherwise)")
# default list when the coach never set one
s, room2 = post("/api/room", {})
time.sleep(0.1)
s, r = post("/api/room/%s/reply" % room2["code"], {"text": "\U0001f44d"})
ok(s == 200, "default reply list applies when the coach set none")

# clear
post("/api/room/%s/pub" % code, {"token": tok, "type": "clear"})
ev, m = w2.next("clear")
ok(True, "clear arrives")
print("all passed in %.1fs against %s" % (time.time() - t0, BASE))
