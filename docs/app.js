/* Live captions: landing, Speak (coach), Watch (her phone), Solo. No dependencies but vendor/qr.js. */
"use strict";
const $ = (id) => document.getElementById(id);
/* Two flavours from one codebase: the self-hosted server (relay under /api) and the static GitHub Pages build
   (config.js sets static=true; relay = encrypted public MQTT brokers, see mqtt_relay.js). */
const STATIC = !!(window.CAPTIONS && window.CAPTIONS.static);
if (STATIC) document.documentElement.classList.add("static");
const LS = {
  get(k, d) { try { const v = localStorage.getItem("cap." + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("cap." + k, JSON.stringify(v)); } catch (e) {} },
};
const DEFAULT_DRILLS = ["passing / pass", "dribbling / dribble", "shooting / shoot / shot", "water break / water / drink",
  "warm up / warmup / warm-up", "stretching / stretch", "defense / defence", "scrimmage / game", "cool down", "huddle"];
const drillList = () => LS.get("drills", DEFAULT_DRILLS);
const drillName = (entry) => entry.split("/")[0].trim();
const DEFAULT_REPLIES = ["✅ Yes", "❌ No", "🔁 Again?", "✋ Break", "💧 Water", "🤕 Hurt", "🏁 Done", "👍"];
const replyList = () => { const l = LS.get("replies", null); return Array.isArray(l) && l.length ? l : DEFAULT_REPLIES; };
const GRACE_MS = 2500;   // speech phrases closer together than this are one instruction: they stack instead of replacing
const clockTime =(t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/* ---------------- caption screen renderer ---------------- */
class Screen {
  constructor(el, opts = {}) {
    this.el = el; this.keep = opts.keep || 8; this.fsKey = opts.fsKey;
    el.innerHTML = '<div class="drill none"><span class="lbl">DRILL</span><span class="name"></span></div><div class="lines"></div>';
    this.drillEl = el.querySelector(".drill"); this.nameEl = el.querySelector(".name"); this.linesEl = el.querySelector(".lines");
    this.lines = []; this.interim = ""; this.drill = ""; this.placeholder = opts.placeholder || "Waiting for words…";
    if (this.fsKey) this.setFont(LS.get(this.fsKey, Math.round(Math.min(innerWidth, 700) / 7)));
    this.render();
  }
  setFont(px) { px = Math.max(18, Math.min(180, px)); this.fs = px; this.el.style.setProperty("--fs", px + "px"); if (this.fsKey) LS.set(this.fsKey, px); }
  bump(d) { this.setFont(this.fs + d); this.render(); }
  load(st) { this.lines = (st.lines || []).slice(-30); this.interim = st.interim || ""; this.setDrill(st.drill || "", false); this.render(); }
  final(t) { t = (t || "").trim(); if (t) this.lines.push(t); if (this.lines.length > 30) this.lines.shift(); this.interim = ""; this.render(); }
  setInterim(t) { this.interim = t || ""; this.render(); }
  clear() { this.lines = []; this.interim = ""; this.render(); }
  clearAll() { this.lines = []; this.interim = ""; this.setDrill("", false); this.render(); }   // words and the drill banner
  setDrill(d, flash = true) {
    this.drill = d || "";
    this.nameEl.textContent = this.drill; this.drillEl.classList.toggle("none", !this.drill);
    // a drill message always flashes, even the same drill again: that is how she sees a new command
    if (flash && this.drill) { this.drillEl.classList.remove("flash"); void this.drillEl.offsetWidth; this.drillEl.classList.add("flash"); }
  }
  render() {
    const items = this.lines.slice(-this.keep).map((t) => ({ t, k: "" }));
    if (this.interim.trim()) items.push({ t: this.interim, k: "interim" });
    const f = document.createDocumentFragment();
    const sp = document.createElement("div"); sp.className = "spacer"; f.appendChild(sp);
    if (!items.length) { const e = document.createElement("div"); e.className = "empty"; e.textContent = this.placeholder; f.appendChild(e); }
    items.forEach((it, i) => {
      const d = document.createElement("div");
      d.className = "line " + it.k + (i === items.length - 1 ? " cur" : i === items.length - 2 ? " prev" : "");
      d.textContent = it.t; f.appendChild(d);
    });
    this.linesEl.replaceChildren(f);
    this.linesEl.scrollTop = this.linesEl.scrollHeight;
  }
}

/* ---------------- drill matcher ---------------- */
function makeMatcher(entries) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rules = [];
  for (const e of entries) {
    const name = drillName(e); if (!name) continue;
    for (const a of e.split("/").map((s) => s.trim()).filter(Boolean))
      rules.push({ name, re: new RegExp("\\b" + esc(a.toLowerCase()).replace(/[\s-]+/g, "[\\s-]*") + "(?:s|es)?\\b", "g") });
  }
  // returns the drill mentioned LAST in the text (or "")
  return (text) => {
    const t = (text || "").toLowerCase(); let best = "", at = -1;
    for (const r of rules) { r.re.lastIndex = 0; let m; while ((m = r.re.exec(t))) { if (m.index >= at) { at = m.index; best = r.name; } } }
    return best;
  };
}

/* ---------------- speech recognition with auto-restart ---------------- */
class Listener {
  constructor(h) { this.h = h; this.want = false; this.lang = "en-CA"; this.fails = 0; this.lastFinal = ""; this.lastFinalAt = 0; }
  static supported() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); }
  start() {
    if (!Listener.supported()) { this.h.error("This browser has no speech recognition. Use Chrome on Android or Safari on iPhone."); return; }
    this.want = true; this._go();
  }
  stop() { this.want = false; clearTimeout(this.t); if (this.r) { try { this.r.abort(); } catch (e) {} } this.r = null; this.h.state(false); }
  _go() {
    if (!this.want) return;
    const R = window.SpeechRecognition || window.webkitSpeechRecognition;
    const r = new R(); this.r = r;
    r.lang = this.lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
    r.onstart = () => { this.h.state(true); this.h.error(""); };
    r.onresult = (ev) => {
      this.fails = 0; let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i], txt = res[0].transcript;
        if (res.isFinal) {
          const clean = txt.trim(), now = Date.now();
          if (clean && !(clean === this.lastFinal && now - this.lastFinalAt < 3000)) { this.lastFinal = clean; this.lastFinalAt = now; this.h.final(clean); }
        } else interim += txt;
      }
      this.h.interim(interim.trim());
    };
    r.onerror = (e) => {
      if (e.error === "language-not-supported" && this.lang !== "en-US") { this.lang = "en-US"; return; }
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        this.want = false; this.h.error("Microphone blocked. Allow the mic for this site in the browser settings, then tap Start again."); return;
      }
      if (e.error !== "no-speech" && e.error !== "aborted") { this.fails++; this.h.error("Speech: " + e.error + " (restarting)"); }
    };
    r.onend = () => {
      if (this.r !== r) return;
      this.h.interim("");
      if (!this.want) { this.h.state(false); return; }
      clearTimeout(this.t); this.t = setTimeout(() => this._go(), Math.min(250 * Math.pow(2, this.fails), 5000));
    };
    try { r.start(); } catch (e) { this.fails++; this.t = setTimeout(() => this._go(), 1000); }
  }
}

/* ---------------- wake lock ---------------- */
const Wake = {
  want: false, lock: null,
  async on() { this.want = true; await this._get(); },
  off() { this.want = false; if (this.lock) { this.lock.release().catch(() => {}); this.lock = null; } },
  async _get() {
    if (!this.want || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    if (this.lock && !this.lock.released) return;
    try { this.lock = await navigator.wakeLock.request("screen"); this.lock.addEventListener("release", () => { this.lock = null; }); } catch (e) {}
  },
};
document.addEventListener("visibilitychange", () => Wake._get());
// iOS sometimes needs a gesture: retry on any tap
document.addEventListener("click", () => Wake._get(), true);

/* ---------------- her replies ----------------
   Her side: big hold-to-send buttons (ReplyPanel). Coach side (Speak) and Solo: Inbox shows each arriving reply as a
   full-screen banner with the time, vibrates where the browser can (not iOS Safari: the flash is what counts), keeps a
   short recent list, and goes away when tapped. */
const Inbox = {
  items: [], count: 0,
  init() {
    if (this.ready) return; this.ready = true;
    $("reply-overlay").addEventListener("click", () => this.dismiss());
  },
  push(text, t) {
    this.init(); t = t || Date.now();
    this.items.unshift({ text, t }); if (this.items.length > 20) this.items.pop();
    this.count++; this.render();
    const o = $("reply-overlay"); o.hidden = false; o.style.animation = "none"; void o.offsetWidth; o.style.animation = "";
    $("ro-text").textContent = text; $("ro-time").textContent = clockTime(t); $("ro-count").textContent = this.count > 1 ? "(" + this.count + " new)" : "";
    try { if (navigator.vibrate) navigator.vibrate([300, 120, 300, 120, 300]); } catch (e) {}
  },
  dismiss() { this.count = 0; $("reply-overlay").hidden = true; },
  render() {
    const line = (it, big) => { const d = document.createElement("div"); const b = document.createElement(big ? "b" : "span"); b.textContent = it.text; const sm = document.createElement("small"); sm.textContent = clockTime(it.t); d.append(b, sm); return d; };
    const list = $("replies-recent");
    if (list) { list.replaceChildren(...this.items.slice(0, 5).map((it) => line(it, true))); const h = $("replies-hint"); if (h) h.textContent = this.items.length ? "(latest first)" : "(none yet)"; }
    $("ro-recent").replaceChildren(...this.items.slice(1, 4).map((it) => line(it, false)));
  },
};

const splitReply = (t) => {
  const m = /^(\S+)\s+(.+)$/.exec(t);
  if (m && !/[A-Za-z0-9]/.test(m[1])) return [m[1], m[2]];
  return /[A-Za-z0-9]/.test(t) ? ["", t] : [t, ""];
};
/* o: {list, send(text) -> Promise<bool>, openKey, openDefault}. Hold ~0.5 s to send; the fill shows progress; a bump does nothing. */
function ReplyPanel(o) {
  const HOLD_MS = 500, LOCK_MS = 1200;
  const panel = $("reply-panel"), grid = $("rp-grid"), st = $("rp-status"), tog = $("rp-toggle"), view = $("v-screen");
  let locked = false, stT = null, alive = true, shown = "";
  const idle = () => { st.className = "rp-status"; st.textContent = "Hold a button to answer the coach"; };
  const say = (cls, txt, ms) => { st.className = "rp-status " + cls; st.textContent = txt; clearTimeout(stT); stT = setTimeout(idle, ms); };
  const measure = () => { view.style.setProperty("--rp-h", (panel.hidden ? 0 : panel.offsetHeight) + "px"); };
  const setOpen = (on) => {
    panel.hidden = !on; view.classList.toggle("rp-open", on); tog.setAttribute("aria-expanded", String(on)); tog.classList.toggle("on", !on);
    LS.set(o.openKey, on); measure();
  };
  const fire = async (btn, text) => {
    locked = true; grid.querySelectorAll(".rb").forEach((b) => b.classList.add("lock")); say("", "Sending…", 8000);
    let ok = false; try { ok = await o.send(text); } catch (e) {}
    if (!alive) return;
    if (ok) { btn.classList.add("sent"); say("sent", "Sent ✓  " + text, 2500); }
    else say("bad", "Not sent. Hold the button again.", 4000);
    setTimeout(() => { locked = false; grid.querySelectorAll(".rb").forEach((b) => b.classList.remove("lock", "sent")); }, ok ? LOCK_MS + 800 : 400);
  };
  const holdable = (btn, text) => {
    const fill = btn.querySelector(".fill"); let timer = null;
    const stop = () => { if (!timer) return; clearTimeout(timer); timer = null; btn.classList.remove("holding"); fill.style.transition = "none"; fill.style.transform = "scaleX(0)"; };
    const start = (e) => {
      if (e.cancelable) e.preventDefault();
      if (locked || timer) return;
      btn.classList.add("holding"); fill.style.transition = "transform " + HOLD_MS + "ms linear"; void fill.offsetWidth; fill.style.transform = "scaleX(1)";
      timer = setTimeout(() => { timer = null; stop(); fire(btn, text); }, HOLD_MS);
    };
    btn.addEventListener("pointerdown", start);
    ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => btn.addEventListener(ev, stop));
    btn.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) start(e); });
    btn.addEventListener("keyup", stop); btn.addEventListener("blur", stop);
    btn.addEventListener("contextmenu", (e) => e.preventDefault());
  };
  const setList = (list) => {
    list = (list && list.length ? list : DEFAULT_REPLIES).slice(0, 12);
    const key = JSON.stringify(list); if (key === shown && grid.children.length) return;   // do not rebuild (and cancel a hold) when nothing changed
    shown = key; grid.replaceChildren();
    list.forEach((text) => {
      const [em, tx] = splitReply(text);
      const b = document.createElement("button"); b.type = "button"; b.className = "rb"; b.dataset.reply = text; b.setAttribute("aria-label", "Hold to send: " + text);
      const f = document.createElement("span"); f.className = "fill";
      const e1 = document.createElement("span"); e1.className = "em"; e1.textContent = em;
      const t1 = document.createElement("span"); t1.className = "tx"; t1.textContent = tx;
      b.append(f, e1, t1); holdable(b, text); grid.appendChild(b);
    });
    measure();
  };
  const onResize = () => measure();
  tog.hidden = false; tog.onclick = () => setOpen(panel.hidden);
  addEventListener("resize", onResize); idle(); setList(o.list);
  setOpen(LS.get(o.openKey, o.openDefault));
  return { setList, leave() { alive = false; clearTimeout(stT); removeEventListener("resize", onResize); tog.hidden = true; panel.hidden = true; view.classList.remove("rp-open"); view.style.removeProperty("--rp-h"); } };
}

/* ---------------- views ---------------- */
let current = null; // active controller with .leave()
function show(id) { document.querySelectorAll(".view").forEach((v) => v.classList.toggle("on", v.id === id)); }
function route() {
  if (current && current.leave) current.leave(); current = null;
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b] = h.split("/");
  if (a === "speak") current = Speak();
  else if (a === "solo") current = Solo();
  else if (a === "watch" && b && STATIC) {
    const secret = CapRelay.normSecret(b);
    if (secret) current = WatchStatic(secret); else { show("v-join"); $("join-err").textContent = "That link or code is not complete. Ask the coach for the QR code again."; }
  }
  else if (a === "watch" && b) current = Watch(b.toUpperCase());
  else if (a === "watch") { show("v-join"); $("join-err").textContent = ""; const lastCode = LS.get("lastWatch", ""); $("join-code").value = STATIC && lastCode ? CapRelay.fmtSecret(lastCode) : lastCode; }
  else { show("v-home"); Wake.off(); }
}
addEventListener("hashchange", route);
if (STATIC) {
  // typed join code = the whole 16-character secret (the QR / link carries the same thing)
  const inp = $("join-code");
  inp.removeAttribute("maxlength"); inp.placeholder = "XXXX-XXXX-XXXX-XXXX"; inp.style.fontSize = "1.5rem"; inp.style.letterSpacing = "0.05em";
  $("join-hint").textContent = "Scan the coach's QR code with the camera, or type the 16-character code shown under it";
}
$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (STATIC) {
    const s = CapRelay.normSecret($("join-code").value);
    if (s) location.hash = "#/watch/" + s; else $("join-err").textContent = "The code has 16 letters and numbers (4 groups of 4). Check it and try again.";
    return;
  }
  const c = $("join-code").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length >= 4) location.hash = "#/watch/" + c;
});

/* full-screen caption view shared by Watch and Solo */
let bigScreen = null;
function screenView(placeholder) {
  show("v-screen");
  bigScreen = new Screen($("screen"), { fsKey: "fs", keep: 6, placeholder });
  // tap the words or banner to clear them on this phone (until something new arrives); the reply buttons and HUD sit outside #screen
  $("screen").onclick = () => bigScreen.clearAll();
  $("font-up").onclick = () => bigScreen.bump(6);
  $("font-dn").onclick = () => bigScreen.bump(-6);
  Wake.on();
  return bigScreen;
}
function hud(text, bad) { const s = $("hud-status"); s.textContent = text; s.classList.toggle("bad", !!bad); }

/* ---- Solo ---- */
function Solo() {
  const scr = screenView("Tap 🎤 to start listening");
  const match = makeMatcher(drillList()); let seen = new Set();
  const btn = $("solo-mic"); btn.hidden = false;
  const detect = (t, fin) => { const d = match(t); if (d && !seen.has(d)) { seen.add(d); scr.setDrill(d); } if (fin) seen = new Set(); };
  // a new sentence replaces the old words and drill (same rule as the coach's "replace" switch; continuation within GRACE_MS appends)
  let fresh = true, lastEnd = 0;
  const begin = (t) => { if (!fresh || !t.trim()) return; fresh = false; if (LS.get("autoNext", true) && Date.now() - lastEnd > GRACE_MS) scr.clearAll(); };
  const L = new Listener({
    interim: (t) => { begin(t); scr.setInterim(t); detect(t, false); },
    final: (t) => { begin(t); detect(t, true); scr.final(t); fresh = true; lastEnd = Date.now(); },
    state: (on) => { btn.classList.toggle("on", on); if (L.want) hud(on ? "Listening" : "Restarting…"); else hud("Mic off"); },
    error: (m) => { if (m) hud(m, true); },
  });
  btn.onclick = () => { if (L.want) L.stop(); else L.start(); };
  L.start();
  // one phone does everything: the reply buttons (hidden until opened with 💬) show the banner on this same phone
  Inbox.init();
  const rp = ReplyPanel({ list: replyList(), send: async (t) => { Inbox.push(t, Date.now()); return true; }, openKey: "rpOpenSolo", openDefault: false });
  return { leave() { L.stop(); btn.hidden = true; rp.leave(); Inbox.dismiss(); Wake.off(); } };
}

/* ---- Watch ----
   Transport: SSE first; if no snapshot arrives within 5 s (some proxies, e.g. Cloudflare quick
   tunnels, buffer event streams) fall back to long-polling and remember that for next time. */
function Watch(code) {
  LS.set("lastWatch", code);
  const scr = screenView("Waiting for the coach…");
  $("solo-mic").hidden = true;
  const cid = LS.get("cid", null) || Math.random().toString(36).slice(2, 10); LS.set("cid", cid);
  let es = null, last = Date.now(), alive = true, retry = 0, timer = null, live = false, gotState = false, seq = -1;
  let mode = LS.get("poll", false) || !window.EventSource ? "poll" : "sse", pollGen = 0, ctrl = null;
  const rp = ReplyPanel({ list: DEFAULT_REPLIES, openKey: "rpOpen", openDefault: true, send: async (text) => {
    const r = await fetch("/api/room/" + code + "/reply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, cid }) });
    return r.ok;
  } });
  const status = () => hud((live ? "Live · room " : "Room ") + code + (live ? "" : " · waiting for the coach"), false);
  const apply = (m) => {
    if (m.type === "interim") scr.setInterim(m.text);
    else if (m.type === "final") scr.final(m.text);
    else if (m.type === "drill") scr.setDrill(m.drill);
    else if (m.type === "clear") scr.clear();
    else if (m.type === "replies") rp.setList(m.replies);
    else if (m.type === "state") { live = m.state.live; scr.load(m.state); rp.setList(m.state.replies); }
    if (m.seq != null) seq = m.seq;
  };
  const loadState = (st) => { live = st.live; seq = st.seq; scr.load(st); rp.setList(st.replies); gotState = true; retry = 0; status(); };

  const openSSE = () => {
    if (!alive) return;
    if (es) es.close();
    gotState = false; hud("Connecting to " + code + "…");
    es = new EventSource("/api/room/" + code + "/events");
    es.addEventListener("state", (e) => { last = Date.now(); loadState(JSON.parse(e.data)); });
    es.addEventListener("msg", (e) => { last = Date.now(); apply(JSON.parse(e.data)); status(); });
    es.onerror = () => {
      hud("Reconnecting…", true);
      if (es.readyState === EventSource.CLOSED) { clearTimeout(timer); timer = setTimeout(openSSE, Math.min(1000 * Math.pow(2, retry++), 15000)); }
    };
    clearTimeout(timer);
    timer = setTimeout(() => { if (!gotState && alive && mode === "sse") { mode = "poll"; LS.set("poll", true); if (es) es.close(); es = null; startPoll(); } }, 5000);
  };

  const startPoll = async () => {
    const gen = ++pollGen; seq = -1;
    while (alive && gen === pollGen) {
      ctrl = new AbortController(); const kill = setTimeout(() => ctrl.abort(), 35000);
      try {
        const r = await fetch("/api/room/" + code + "/poll?after=" + seq + "&id=" + cid, { cache: "no-store", signal: ctrl.signal });
        if (!r.ok) throw new Error("http " + r.status);
        const d = await r.json(); last = Date.now();
        if (gen !== pollGen) break;
        if (d.state) loadState(d.state);
        else { (d.msgs || []).forEach(apply); seq = d.seq; retry = 0; status(); }
      } catch (e) {
        if (!alive || gen !== pollGen) break;
        hud("Reconnecting…", true);
        await new Promise((res) => setTimeout(res, Math.min(1000 * Math.pow(2, retry++), 15000)));
      } finally { clearTimeout(kill); }
    }
  };
  const open = () => (mode === "sse" ? openSSE() : startPoll());

  // heartbeat watchdog: SSE pings every 15 s, a long-poll answers within 25 s; anything silent longer is replaced
  const dog = setInterval(() => { if (Date.now() - last > 45000) { last = Date.now(); if (ctrl) ctrl.abort(); open(); } }, 5000);
  const wake = () => {
    if (document.visibilityState !== "visible") return;
    if (mode === "sse" ? (!es || es.readyState !== EventSource.OPEN || Date.now() - last > 20000) : Date.now() - last > 30000) { if (ctrl) ctrl.abort(); open(); }
  };
  document.addEventListener("visibilitychange", wake); addEventListener("online", wake);
  open();
  return { leave() { alive = false; pollGen++; clearInterval(dog); clearTimeout(timer); if (es) es.close(); if (ctrl) ctrl.abort(); document.removeEventListener("visibilitychange", wake); removeEventListener("online", wake); rp.leave(); Wake.off(); } };
}

/* ---- Watch, static build: encrypted MQTT relay (see mqtt_relay.js) ---- */
function WatchStatic(secret) {
  LS.set("lastWatch", secret);
  const scr = screenView("Waiting for the coach…");
  $("solo-mic").hidden = true;
  let up = 0, total = 2, live = false, w = null;
  const rp = ReplyPanel({ list: DEFAULT_REPLIES, openKey: "rpOpen", openDefault: true, send: (text) => (w ? w.sendReply(text) : false) });
  const status = () => {
    if (!up) hud("Connecting…", true);
    else hud(live ? "Live" : "Connected · waiting for the coach", false);
  };
  w = new CapRelay.Watcher({
    secret,
    onState: (st) => { scr.load(st); rp.setList(st.replies); },
    onMsg: (m) => {
      if (m.type === "replies") rp.setList(m.replies);
      if (m.type === "interim") scr.setInterim(m.text);
      else if (m.type === "final") scr.final(m.text);
      else if (m.type === "drill") scr.setDrill(m.drill);
      else if (m.type === "clear") scr.clear();
    },
    onNet: (u, t) => { up = u; total = t; status(); },
    onLive: (l) => { live = l; status(); },
  });
  status();
  w.ready.catch(() => hud("This browser can't decrypt here. Use up-to-date Chrome or Safari.", true));
  const wake = () => { if (document.visibilityState === "visible") w.kick(); };
  document.addEventListener("visibilitychange", wake); addEventListener("online", wake);
  return { leave() { w.stop(); document.removeEventListener("visibilitychange", wake); removeEventListener("online", wake); rp.leave(); Wake.off(); } };
}

/* ---- Speak (coach) ---- */
function Speak() {
  show("v-speak");
  const preview = new Screen($("speak-screen"), { keep: 4, placeholder: "Nothing yet" });
  preview.setFont(26);
  let room = LS.get("room", null), alive = true;
  Inbox.init(); Inbox.render();
  let match = makeMatcher(drillList()), seen = new Set(), drill = "";
  const net = (ok) => { $("speak-net").className = "dot " + (ok ? "ok" : "bad"); };

  /* ordered sender: finals/drills queue; interim coalesces to the newest */
  const q = []; let busy = false;
  const api = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  /* static build: one encrypted channel per join secret; state (lines, drill) is kept so a reload keeps the banner */
  let chan = null, saved = LS.get("cstate", {});
  const openChan = () => {
    if (chan) chan.stop(false);
    chan = new CapRelay.Coach({
      secret: room.secret, drills: drillList().map(drillName), replies: replyList(), initial: saved,
      onReply: (m) => { Inbox.push(m.text, m.t); saved.rid = m.id; LS.set("cstate", saved); },
      onNet: (u) => net(u > 0),
      onState: (st) => { saved = { lines: st.lines, drill: st.drill, rid: st.rid }; LS.set("cstate", saved); },
    });
    chan.ready.catch(() => { $("mic-msg").textContent = "This browser can't encrypt here. Open the page from https://robroth.ca/captions/ in an up-to-date Chrome or Safari."; });
  };
  const claimStatic = async () => {
    if (!room || !room.secret) { room = { secret: CapRelay.genSecret() }; LS.set("room", room); saved = {}; LS.set("cstate", saved); }
    showRoom(); net(false); openChan();
  };
  const claim = STATIC ? claimStatic : async () => {
    const body = { drills: drillList().map(drillName), replies: replyList() };
    if (room) { body.code = room.code; body.token = room.token; }
    const r = await api("/api/room", body);
    if (r.status >= 300) throw new Error(r.data.error || "room failed");
    room = { code: r.data.code, token: r.data.token }; LS.set("room", room);
    showRoom(); net(true);
  };
  const send = (msg) => {
    if (STATIC) { if (chan) chan.send(msg); return; }
    if (msg.type === "interim" && q.length && q[q.length - 1].type === "interim") q[q.length - 1] = msg; else q.push(msg);
    pump();
  };
  let backoff = 500;
  const pump = async () => {
    if (busy || !alive) return; busy = true;
    while (q.length && alive) {
      try {
        if (!room) await claim();
        const r = await api("/api/room/" + room.code + "/pub", Object.assign({ token: room.token }, q[0]));
        if (r.status === 404 || r.status === 403) { await claim(); continue; } // server restarted or code taken: reclaim
        q.shift(); net(true); backoff = 500;
        if (r.data && r.data.watchers != null) { $("speak-net").title = r.data.watchers + " watching"; $("watchers").textContent = r.data.watchers ? r.data.watchers + " watching" : "no one watching"; }
      } catch (e) {
        net(false); await new Promise((res) => setTimeout(res, backoff)); backoff = Math.min(backoff * 2, 8000);
        // drop stale interims while offline
        while (q.length > 1 && q[0].type === "interim") q.shift();
      }
    }
    busy = false;
  };

  const setDrill = (d) => {
    drill = d; preview.setDrill(d); $("speak-drill").textContent = d || "none";
    document.querySelectorAll("#drill-buttons button").forEach((b) => b.classList.toggle("cur", b.dataset.d === d));
    send({ type: "drill", drill: d });
  };
  const detect = (t, fin) => { const d = match(t); if (d && !seen.has(d)) { seen.add(d); setDrill(d); } if (fin) seen = new Set(); };
  /* Moving on: clear her screen (words + banner). Used by the big Clear / Next button and by "replace" mode. */
  const autoNext = () => $("auto-next").checked;
  const clearBoth = () => { preview.clear(); send({ type: "clear" }); if (drill) setDrill(""); };
  const clearWords = () => { preview.clear(); send({ type: "clear" }); };   // always sent: her screen may hold words this phone no longer remembers (page reload)
  // first words of a new message: wipe the old words, and the old drill unless this message names one. Typed text always counts as new;
  // speech phrases within GRACE_MS of the last one are the same instruction and stack.
  let fresh = true, lastEnd = 0;
  const begin = (t, typed) => {
    if (!typed && (!fresh || !t.trim())) return; fresh = false;
    if (!autoNext() || (!typed && Date.now() - lastEnd <= GRACE_MS)) return;
    clearWords(); if (drill && !match(t)) setDrill("");
  };
  const pick = (n) => { if (autoNext()) clearWords(); setDrill(n); };   // drill button / lip-read drill
  const drawDrills = () => {
    const box = $("drill-buttons"); box.replaceChildren();
    drillList().forEach((e) => {
      const n = drillName(e); if (!n) return;
      const b = document.createElement("button"); b.textContent = n; b.dataset.d = n; b.classList.toggle("cur", n === drill);
      b.onclick = () => pick(n); box.appendChild(b);
    });
    match = makeMatcher(drillList());
  };

  const showRoom = () => {
    if (STATIC) {
      $("room-code").textContent = CapRelay.fmtSecret(room.secret);
      const link = location.origin + location.pathname.replace(/index\.html$/, "") + "#/watch/" + room.secret;
      $("watch-link").textContent = link; drawQR($("qr"), link); return;
    }
    $("room-code").textContent = room.code;
    const link = location.origin + "/w/" + room.code;
    $("watch-link").textContent = link;
    drawQR($("qr"), link);
  };

  const L = new Listener({
    interim: (t) => { begin(t, false); preview.setInterim(t); send({ type: "interim", text: t }); detect(t, false); },
    final: (t) => { begin(t, false); detect(t, true); preview.final(t); send({ type: "final", text: t }); fresh = true; lastEnd = Date.now(); },
    state: (on) => { const b = $("mic"); b.classList.toggle("on", L.want); b.textContent = L.want ? (on ? "⏹ Stop listening" : "⏹ Stop (restarting…)") : "🎤 Start listening"; },
    error: (m) => { $("mic-msg").textContent = m; },
  });
  $("mic").onclick = () => { if (L.want) L.stop(); else { L.start(); Wake.on(); } };
  $("show-qr").onclick = () => { $("qr-box").hidden = !$("qr-box").hidden; };
  $("hide-qr").onclick = () => { $("qr-box").hidden = true; };
  $("copy-link").onclick = () => { navigator.clipboard && navigator.clipboard.writeText($("watch-link").textContent); };
  $("new-room").onclick = async () => {
    if (!confirm("Make a new code? Her phone will need the new code.")) return;
    if (STATIC) { if (chan) chan.stop(true); chan = null; room = null; LS.set("room", null); await claim(); $("qr-box").hidden = false; if (drill) send({ type: "drill", drill }); return; }
    room = null; LS.set("room", null); try { await claim(); send({ type: "drill", drill }); } catch (e) { net(false); } };
  $("auto-next").checked = LS.get("autoNext", true);
  $("auto-next").onchange = () => LS.set("autoNext", $("auto-next").checked);
  $("next-btn").onclick = () => { clearBoth(); fresh = true; lastEnd = 0; seen = new Set(); };
  $("clear-drill").onclick = () => setDrill("");
  $("clear-text").onclick = () => { preview.clear(); send({ type: "clear" }); };
  $("edit-drills").onclick = () => { $("drill-editor").hidden = !$("drill-editor").hidden; $("drill-text").value = drillList().join("\n"); };
  $("reset-drills").onclick = () => { $("drill-text").value = DEFAULT_DRILLS.join("\n"); };
  $("save-drills").onclick = () => {
    const list = $("drill-text").value.split("\n").map((s) => s.trim()).filter(Boolean);
    LS.set("drills", list); drawDrills(); $("drill-editor").hidden = true;
    send({ type: "drills", drills: list.map(drillName) });
  };
  $("edit-replies").onclick = () => { $("reply-editor").hidden = !$("reply-editor").hidden; $("reply-text").value = replyList().join("\n"); };
  $("reset-replies").onclick = () => { $("reply-text").value = DEFAULT_REPLIES.join("\n"); };
  $("save-replies").onclick = () => {
    const list = $("reply-text").value.split("\n").map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 12);
    LS.set("replies", list.length ? list : null); $("reply-editor").hidden = true;
    send({ type: "replies", replies: replyList() });
  };
  // server build: her replies come over a long-poll with the room token (the last 20 are kept, so a reconnect gets the latest)
  let rafter = -1, rctl = null;
  const replyLoop = async () => {
    while (alive && !STATIC) {
      if (!room) { await new Promise((res) => setTimeout(res, 1000)); continue; }
      rctl = new AbortController(); const kill = setTimeout(() => rctl.abort(), 35000);
      try {
        const r = await fetch("/api/room/" + room.code + "/replies?after=" + rafter + "&token=" + encodeURIComponent(room.token), { cache: "no-store", signal: rctl.signal });
        if (!r.ok) throw new Error("http " + r.status);
        const d = await r.json(); rafter = d.seq;
        (d.replies || []).filter((m) => m.age < 120000).forEach((m) => Inbox.push(m.text, Date.now() - m.age));
      } catch (e) { if (alive) await new Promise((res) => setTimeout(res, 2000)); }
      finally { clearTimeout(kill); }
    }
  };
  $("type-form").onsubmit = (e) => {
    e.preventDefault(); const t = $("type-text").value.trim(); if (!t) return;
    $("type-text").value = ""; begin(t, true); detect(t, true); preview.final(t); send({ type: "final", text: t }); fresh = true; lastEnd = 0;
  };

  // lip reading needs the self-hosted server (camera video goes to its model); hidden in the static build
  if (STATIC) $("lips-box").hidden = true;
  const lipsCtl = STATIC ? { stop() {} } : Lips({ room: () => room, drills: drillList, setDrill: pick, sendText: (t) => { begin(t, true); preview.final(t); send({ type: "final", text: t }); } });

  drawDrills();
  $("qr-box").hidden = !!LS.get("qrSeen", false); LS.set("qrSeen", true);
  if (STATIC) { $("watchers").textContent = ""; if (saved.drill) { drill = saved.drill; preview.setDrill(drill, false); $("speak-drill").textContent = drill; (saved.lines || []).forEach((t) => preview.final(t)); drawDrills(); } }
  claim().then(() => {}).catch(() => net(false));
  replyLoop();
  Wake.on();
  const wakeNet = () => { if (STATIC && document.visibilityState === "visible" && chan) chan.kick(false); };
  document.addEventListener("visibilitychange", wakeNet); addEventListener("online", wakeNet);
  return { leave() { alive = false; if (rctl) rctl.abort(); Inbox.dismiss(); L.stop(); lipsCtl.stop(); if (chan) chan.stop(false); document.removeEventListener("visibilitychange", wakeNet); removeEventListener("online", wakeNet); Wake.off(); } };
}

/* ---- Lip reading (coach phone camera -> server -> text/drill) ----
   Hold button: record while held (max 5 s), server picks the drill (closed vocabulary).
   Continuous: back-to-back 4 s clips; drills only when clearly seen; sentences only if the box is ticked. */
function Lips(o) {
  let stream = null, cont = false, holdRec = null, inflight = 0;
  const msg = (t) => { $("lips-msg").textContent = t; };
  $("lips-text").checked = LS.get("lipsText", false);
  $("lips-text").onchange = () => LS.set("lipsText", $("lips-text").checked);
  const mime = () => ["video/webm;codecs=vp8", "video/webm", "video/mp4"].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || "";
  async function cam() {
    if (stream && stream.active) return stream;
    if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error("This browser cannot record video.");
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, min: 20 } } });
    const v = $("lips-cam"); v.srcObject = stream; v.hidden = false; v.play && v.play().catch(() => {});
    return stream;
  }
  function record(ms) {  // resolves with a Blob; .stop() ends early
    const rec = new MediaRecorder(stream, mime() ? { mimeType: mime(), videoBitsPerSecond: 1500000 } : undefined);
    const parts = [];
    const p = new Promise((res) => { rec.ondataavailable = (e) => e.data && e.data.size && parts.push(e.data); rec.onstop = () => res(new Blob(parts, { type: rec.mimeType || "video/webm" })); });
    rec.start(); const t = setTimeout(() => rec.state !== "inactive" && rec.stop(), ms);
    p.stop = () => { clearTimeout(t); if (rec.state !== "inactive") rec.stop(); };
    return p;
  }
  async function upload(blob, mode) {
    const room = o.room(); if (!room || blob.size < 2000) return;
    if (inflight >= 2 && mode !== "drill") return; // phone is ahead of the server: skip
    inflight++;
    try {
      const r = await fetch("/api/room/" + room.code + "/lips?mode=" + mode + "&token=" + encodeURIComponent(room.token),
        { method: "POST", body: blob, headers: { "Content-Type": blob.type || "video/webm", "X-Drills": encodeURIComponent(JSON.stringify(o.drills())) } });
      const d = await r.json().catch(() => ({}));
      if (d.busy) return;
      if (!r.ok || d.error) { msg("Lips: " + (d.error || "error " + r.status)); return; }
      if (d.face < 0.5) { msg("Lips: can't see your face clearly (" + Math.round(d.face * 100) + "% of frames)"); return; }
      const top = (d.spot || [])[0];
      msg("Lips read: \u201c" + (d.text || "…").toLowerCase() + "\u201d" + (d.drill ? "  →  drill: " + d.drill : top && mode === "drill" ? "  (no drill sure; best guess " + top[1] + ")" : "") + "  [" + d.total + " s]");
      if (d.drill) o.setDrill(d.drill);
      if ($("lips-text").checked && d.text && mode === "free") o.sendText("👄 " + d.text.toLowerCase());
    } catch (e) { msg("Lips: network error"); } finally { inflight--; }
  }
  // hold to say a drill
  const hold = $("lips-hold");
  const down = async (e) => {
    e.preventDefault(); if (holdRec) return;
    try { await cam(); } catch (err) { msg(err.message || "Camera blocked: allow the camera for this site."); return; }
    hold.classList.add("on"); hold.textContent = "👄 Recording… release when done";
    holdRec = record(5000);
    const blob = await holdRec; holdRec = null;
    hold.classList.remove("on"); hold.textContent = "👄 Hold & say a drill"; msg("Lips: reading…");
    upload(blob, "drill");
  };
  const up = (e) => { e.preventDefault(); if (holdRec) holdRec.stop(); };
  hold.addEventListener("pointerdown", down); hold.addEventListener("pointerup", up);
  hold.addEventListener("pointercancel", up); hold.addEventListener("pointerleave", up);
  hold.addEventListener("contextmenu", (e) => e.preventDefault());
  // continuous
  const cbtn = $("lips-cont");
  cbtn.onclick = async () => {
    if (cont) { cont = false; cbtn.textContent = "Continuous lips: off"; return; }
    try { await cam(); } catch (err) { msg(err.message || "Camera blocked: allow the camera for this site."); return; }
    cont = true; cbtn.textContent = "Continuous lips: ON"; Wake.on();
    while (cont) { const b = await record(4000); if (!cont) break; upload(b, "free"); }
  };
  return { stop() { cont = false; if (holdRec) holdRec.stop(); if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; } };
}

function drawQR(canvas, text) {
  if (!window.makeQR) return;
  const m = window.makeQR(text, "M"), n = m.length, quiet = 4, s = 8, size = (n + quiet * 2) * s;
  canvas.width = canvas.height = size;
  const c = canvas.getContext("2d"); c.fillStyle = "#fff"; c.fillRect(0, 0, size, size); c.fillStyle = "#000";
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (m[r][k]) c.fillRect((k + quiet) * s, (r + quiet) * s, s, s);
}

if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {}));
route();
