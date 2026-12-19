/* Static-build relay: end-to-end encrypted captions over public MQTT brokers (secure WebSockets).
   Works in the browser (global `mqtt` from vendor/mqtt.min.js) and in node (tests/test_mqtt_e2e.js).

   Join secret: 16 Crockford base32 chars = 80 random bits. It is the only thing the watcher needs, and it
   only ever travels in the URL fragment (#/watch/SECRET), in the QR code, or typed by hand. From it we
   derive (HKDF-SHA256) the broker topic and the AES-GCM key. The brokers see only the topic hash and
   ciphertext. Brokers are used in parallel (coach publishes to both, watcher listens to both, seq numbers
   remove duplicates), so one broker being down does not stop captions.

   Topics (under robroth/captions/v1/<hash>/):  s = retained state snapshot, e = live events, h = watcher hello,
   r = her replies (watcher -> coach, never retained; the coach acks with `rid` in its state, and the watcher
   re-sends an unacked reply when the coach comes back).
   Payloads are base64 of iv(12) + AES-GCM ciphertext; the topic suffix is bound in as additional data. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CapRelay = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const BROKERS = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt"];
  const PREFIX = "robroth/captions/v1/";
  const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const INTERIM_MS = 250;      // about 4 interim publishes per second
  const PING_MS = 15000;       // coach heartbeat so the watcher can tell "coach is here"
  const LIVE_MS = 40000;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const subtle = () => globalThis.crypto.subtle;

  /* ---- secret helpers ---- */
  function genSecret() {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
    let s = ""; for (let i = 0; i < 16; i++) s += ALPHA[b[i] & 31];
    return s;
  }
  // Accepts typed input: any case, dashes/spaces, Crockford look-alikes (O->0, I/L->1). Returns null if invalid.
  function normSecret(s) {
    s = String(s || "").toUpperCase().replace(/[\s\-_.]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    return /^[0-9A-HJKMNP-TV-Z]{16}$/.test(s) ? s : null;
  }
  const fmtSecret = (s) => s.replace(/(.{4})(?=.)/g, "$1-");

  /* ---- crypto ---- */
  const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, "0")).join("");
  const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
  const unb64 = (s) => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  async function derive(secret) {
    const ikm = await subtle().importKey("raw", enc.encode("cap1:" + secret), "HKDF", false, ["deriveBits", "deriveKey"]);
    const p = (info) => ({ name: "HKDF", hash: "SHA-256", salt: enc.encode("robroth-captions"), info: enc.encode(info) });
    const topic = hex(new Uint8Array(await subtle().deriveBits(p("topic"), ikm, 128)));
    const key = await subtle().deriveKey(p("key"), ikm, { name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]);
    return { topic: PREFIX + topic, key };
  }
  async function seal(key, obj, aad) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return b64(out);
  }
  async function open(key, str, aad) {
    try {
      const u = unb64(str);
      const pt = await subtle().decrypt({ name: "AES-GCM", iv: u.slice(0, 12), additionalData: enc.encode(aad) }, key, u.slice(12));
      return JSON.parse(dec.decode(pt));
    } catch (e) { return null; }
  }

  /* ---- several brokers at once ---- */
  class Relay {
    constructor(o) { this.o = o; this.clients = []; this.up = []; this.lastRx = Date.now(); }
    start() {
      const M = this.o.mqtt || globalThis.mqtt;
      (this.o.urls || BROKERS).forEach((url, i) => {
        const c = M.connect(url, Object.assign({ clientId: "cap_" + Math.random().toString(36).slice(2, 12) + i, clean: true, reconnectPeriod: 2000, connectTimeout: 10000, keepalive: 25, resubscribe: true }, globalThis.__capMqttOpts || {}, this.o.mqttOpts || {}));   // __capMqttOpts: test hook only
        this.clients.push(c); this.up.push(false);
        c.on("connect", () => {
          this.up[i] = true;
          // watcher: events + state (+ our own hello); coach: only hellos. After the subscription is active the
          // watcher says hello and the coach answers with its state, so catch-up works even if a broker keeps no retained messages.
          if (this.o.role === "watch") c.subscribe(this.o.topic + "/+", { qos: 1 }, (err) => { if (!err && this.o.onSubscribed) this.o.onSubscribed(c); });
          else { c.subscribe(this.o.topic + "/h", { qos: 0 }); c.subscribe(this.o.topic + "/r", { qos: 1 }); }
          if (this.o.onConnect) this.o.onConnect(c);
          this._status();
        });
        const down = () => { if (this.up[i]) { this.up[i] = false; this._status(); } };
        c.on("close", down); c.on("offline", down); c.on("error", () => {});
        c.on("message", (t, p, pkt) => { this.lastRx = Date.now(); this.o.onPacket(t.slice(this.o.topic.length + 1), p.toString(), !!(pkt && pkt.retain)); });
      });
    }
    _status() { if (this.o.onStatus) this.o.onStatus(this.up.filter(Boolean).length, this.up.length); }
    publish(sub, payload, qos, retain, only) {
      (only ? [only] : this.clients).forEach((c) => { if (c.connected) c.publish(this.o.topic + "/" + sub, payload, { qos, retain: !!retain }, () => {}); });
    }
    // after the phone slept: reconnect brokers that are down, or all of them if we have heard nothing for a while
    kick(all) { this.clients.forEach((c, i) => { if (all || !this.up[i]) { try { c.reconnect(); } catch (e) {} } }); }
    end(clearSub) {
      this.clients.forEach((c) => {
        try { if (clearSub && c.connected) c.publish(this.o.topic + "/" + clearSub, "", { qos: 1, retain: true }); c.end(false); } catch (e) {}
      });
    }
  }

  /* ---- coach side ---- */
  class Coach {
    constructor(o) {   // o: {secret, drills, initial:{lines,drill}, onNet(up,total), onState(state), mqtt, urls}
      this.o = o; const i = o.initial || {};
      this.st = { lines: (i.lines || []).slice(-30), drill: i.drill || "", drills: o.drills || [], replies: o.replies || [], rid: i.rid || "", seq: 0 };
      this.seen = new Set(); this.lastReply = 0;
      this.lastSeq = 0; this.lastHello = 0; this.chain = Promise.resolve(); this.pending = null; this.timer = null; this.lastInterim = 0; this.dead = false;
      this.ready = this._init();
    }
    nextSeq() { this.lastSeq = Math.max(this.lastSeq + 1, Date.now()); return this.lastSeq; }
    async _init() {
      const d = await derive(this.o.secret); this.topic = d.topic; this.key = d.key; this.st.seq = this.nextSeq();
      if (this.dead) return;
      this.relay = new Relay({ role: "coach", topic: this.topic, urls: this.o.urls, mqtt: this.o.mqtt, mqttOpts: this.o.mqttOpts, onStatus: this.o.onNet, onConnect: (c) => { this._pubState(c); },
        onPacket: async (sub, payload) => {
          if (sub === "r") return this._reply(payload);
          // a watcher said hello: send the state again (not only to the one broker, so duplicates are cheap and deduped by seq)
          if (sub !== "h" || Date.now() - this.lastHello < 1500 || !(await open(this.key, payload, "h"))) return;
          this.lastHello = Date.now(); this._pubState();
        } });
      this.relay.start();
      this.hb = setInterval(() => { this.chain = this.chain.then(async () => this.relay.publish("e", await seal(this.key, { type: "ping" }, "e"), 0, false)).catch(() => {}); }, PING_MS);
    }
    async _reply(payload) {   // her reply: encrypted with the shared key, text must be one of the reply buttons, 1 per ~second
      const m = await open(this.key, payload, "r");
      if (!m || m.type !== "reply" || typeof m.text !== "string" || typeof m.id !== "string" || m.text.length > 200 || m.id.length > 40 || this.dead) return;
      if (this.seen.has(m.id) || m.id === this.st.rid) { if (m.id === this.st.rid) this._pubState(); return; }   // both brokers deliver it, or a re-send we already have
      if (this.st.replies.length && !this.st.replies.includes(m.text)) return;
      if (Date.now() - this.lastReply < 800) return;
      this.lastReply = Date.now(); this.seen.add(m.id); if (this.seen.size > 50) this.seen.delete(this.seen.values().next().value);
      this.st.rid = m.id; this._pubState();
      if (this.o.onReply) this.o.onReply({ text: m.text, id: m.id, t: Date.now() });
    }
    async _pubState(only) { const p = await seal(this.key, Object.assign({ live: true, t: Date.now() }, this.st), "s"); if (!this.dead) this.relay.publish("s", p, 1, true, only); }
    send(msg) {
      if (this.dead) return;
      if (msg.type === "interim") {
        this.pending = msg;
        if (!this.timer) this.timer = setTimeout(() => { this.timer = null; const m = this.pending; this.pending = null; this.lastInterim = Date.now(); if (m) this._queue(m); }, Math.max(0, INTERIM_MS - (Date.now() - this.lastInterim)));
        return;
      }
      clearTimeout(this.timer); this.timer = null; this.pending = null;   // a final / drill supersedes any pending interim
      this._queue(msg);
    }
    _queue(msg) { this.chain = this.chain.then(() => this._emit(msg)).catch(() => {}); }
    async _emit(msg) {
      await this.ready; if (this.dead) return;
      const seq = this.nextSeq(), st = this.st;
      if (msg.type === "interim") { this.relay.publish("e", await seal(this.key, Object.assign({}, msg, { seq }), "e"), 0, false); return; }
      if (msg.type === "final") { st.lines.push(msg.text); if (st.lines.length > 30) st.lines.shift(); }
      else if (msg.type === "clear") st.lines = [];
      else if (msg.type === "drill") st.drill = msg.drill || "";
      else if (msg.type === "drills") st.drills = msg.drills || [];
      else if (msg.type === "replies") st.replies = msg.replies || [];
      st.seq = seq;
      this.relay.publish("e", await seal(this.key, Object.assign({}, msg, { seq }), "e"), 1, false);
      await this._pubState();
      if (this.o.onState) this.o.onState(st);
    }
    kick(all) { if (this.relay) this.relay.kick(all); }
    stop(clearRetained) { this.dead = true; clearInterval(this.hb); clearTimeout(this.timer); if (this.relay) this.relay.end(clearRetained ? "s" : null); }
  }

  /* ---- watcher side ---- */
  class Watcher {
    constructor(o) {   // o: {secret, onMsg(m), onState(st), onNet(up,total), onLive(bool), mqtt, urls}
      this.o = o; this.seq = 0; this.lastLive = 0; this.live = false; this.chain = Promise.resolve(); this.dead = false;
      this.ready = this._init();
    }
    async _init() {
      const d = await derive(this.o.secret); this.key = d.key;
      if (this.dead) return;
      this.relay = new Relay({ role: "watch", topic: d.topic, urls: this.o.urls, mqtt: this.o.mqtt, mqttOpts: this.o.mqttOpts, onStatus: this.o.onNet,
        onSubscribed: async (c) => { if (!this.o.noHello && !this.dead) this.relay.publish("h", await seal(this.key, { hi: Date.now() }, "h"), 0, false, c); },
        onPacket: (sub, payload, retained) => { this.chain = this.chain.then(() => this._pkt(sub, payload, retained)).catch(() => {}); } });
      this.relay.start();
      this.tick = setInterval(() => this._live(), 3000);
    }
    /* Send her reply. Resolves true when at least one broker took it; it stays pending until the coach's state
       carries its id (rid), and is re-sent when a live state without that id shows up (the coach reconnected). */
    async sendReply(text) {
      await this.ready; if (this.dead || !this.relay) return false;
      const p = { type: "reply", text: String(text).slice(0, 200), id: Math.random().toString(36).slice(2, 12) + Date.now().toString(36), t: Date.now() };
      if (!this.relay.clients.some((c) => c.connected)) return false;
      this.pendingReply = p; await this._pubReply(p); return true;
    }
    async _pubReply(p) { this.relay.publish("r", await seal(this.key, p, "r"), 1, false); }
    _ack(m, retained) {
      const p = this.pendingReply; if (!p) return;
      if (m.rid === p.id || Date.now() - p.t > 120000) this.pendingReply = null;
      else if (!retained && !this.dead) this._pubReply(p).catch(() => {});
    }
    _live() { const l = Date.now() - this.lastLive < LIVE_MS; if (l !== this.live) { this.live = l; if (this.o.onLive) this.o.onLive(l); } }
    async _pkt(sub, payload, retained) {
      if (this.dead || (sub !== "s" && sub !== "e") || !payload) return;
      const m = await open(this.key, payload, sub); if (!m) return;
      if (!retained) { this.lastLive = Date.now(); this._live(); }
      if (sub === "s") this._ack(m, retained);
      if (sub === "s") { if (m.seq > this.seq) { this.seq = m.seq; this.o.onState(m); } }
      else if (m.type === "ping") { /* heartbeat only */ }
      else if (m.seq > this.seq) { this.seq = m.seq; this.o.onMsg(m); }
    }
    // phone woke up: reconnect what is down; if nothing heard for 35 s, restart every connection
    kick() { if (this.relay) this.relay.kick(Date.now() - this.relay.lastRx > 35000 && Date.now() - this.lastLive > 35000); }
    stop() { this.dead = true; clearInterval(this.tick); if (this.relay) this.relay.end(null); }
  }

  return { BROKERS, genSecret, normSecret, fmtSecret, derive, seal, open, Relay, Coach, Watcher, INTERIM_MS };
});
