// Headless end-to-end test of the static relay against the REAL public brokers.
// Uses the vendored mqtt.js and the real site/mqtt_relay.js. Usage: node tests/test_mqtt_e2e.js
const path = require("path");
// the vendored bundle is a plain browser script (`var mqtt = ...`), so run it as a script, like a browser does
// minimal browser-ness so the bundle picks its native-WebSocket transport (node 22 has WebSocket + WebCrypto built in)
globalThis.window = globalThis; globalThis.document = globalThis.document || {};
require("vm").runInThisContext(require("fs").readFileSync(path.join(__dirname, "../site/vendor/mqtt.min.js"), "utf8"));
const mqtt = globalThis.mqtt;
const R = require(path.join(__dirname, "../site/mqtt_relay.js"));
const NATIVE = { timerVariant: "native" };   // node has no Worker; browsers use the default (worker timers survive background throttling)
const sleep =(ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (c, what) => { console.log((c ? "PASS " : "FAIL ") + what); if (!c) failed++; };
async function until(f, ms, what) { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(100); } console.log("   (timeout waiting for " + what + ")"); return false; }

function watcher(secret, urls, noHello) {
  const w = { msgs: [], state: null, up: 0, secret };
  w.w = new R.Watcher({ secret, urls, mqtt, mqttOpts: NATIVE, noHello, onMsg: (m) => w.msgs.push(m), onState: (s) => { w.state = s; }, onNet: (u) => { w.up = u; }, onLive: () => {} });
  return w;
}

async function scenario(name, urls) {
  console.log("--- " + name + " " + JSON.stringify(urls));
  const secret = R.genSecret();
  check(R.normSecret(R.fmtSecret(secret).toLowerCase()) === secret, "typed code round-trips (dashes, lower case)");
  let coachUp = 0;
  const coach = new R.Coach({ secret, urls, mqtt, mqttOpts: NATIVE, drills: ["passing", "water break"], onNet: (u) => { coachUp = u; } });
  const early = watcher(secret, urls);
  check(await until(() => coachUp >= 1 && early.up >= 1, 20000, "connections"), "coach and watcher connected to the broker(s)");
  await sleep(1000);

  coach.send({ type: "drill", drill: "passing" });
  coach.send({ type: "final", text: "Good morning team" });
  check(await until(() => early.msgs.some((m) => m.type === "final" && m.text === "Good morning team"), 15000, "final"), "live final received and decrypted");
  check(early.msgs.some((m) => m.type === "drill" && m.drill === "passing"), "live drill received");

  // interim throttle: 40 interims over 2 s should arrive at about 4/s, never 40
  const before = early.msgs.filter((m) => m.type === "interim").length;
  for (let i = 0; i < 40; i++) { coach.send({ type: "interim", text: "hello " + i }); await sleep(50); }
  await sleep(1500);
  const got = early.msgs.filter((m) => m.type === "interim").length - before;
  check(got >= 3 && got <= 12, "interims throttled: 40 sent in 2 s, " + got + " published (about 4/s)");
  check(early.msgs.filter((m) => m.type === "interim").pop().text === "hello 39", "newest interim is the one delivered last");

  coach.send({ type: "final", text: "Water break in five" });
  coach.send({ type: "drill", drill: "water break" });
  await until(() => early.msgs.some((m) => m.text === "Water break in five") && early.msgs.some((m) => m.drill === "water break"), 15000, "2nd final");

  // late joiner: connects after everything was said and must catch up from the retained state
  const late = watcher(secret, urls);
  const ok = await until(() => late.state, 20000, "retained state");
  check(ok, "late joiner got the state (retained or hello answer)");
  // a broker may serve a stale retained snapshot first; the coach's hello answer then replaces it
  await until(() => late.state && late.state.lines.length === 2, 15000, "state to converge");
  if (late.state) {
    check(JSON.stringify(late.state.lines) === JSON.stringify(["Good morning team", "Water break in five"]), "late joiner has the last lines: " + JSON.stringify(late.state.lines));
    check(late.state.drill === "water break", "late joiner has the current drill: " + late.state.drill);
    check(JSON.stringify(late.state.drills) === JSON.stringify(["passing", "water break"]), "late joiner has the drill list");
  }
  check(late.msgs.length === 0, "late joiner got no stale live events (only state)");

  // retained-only path (no hello): works on brokers that keep retained messages; report which ones do
  const ret = watcher(secret, urls, true);
  const gotRet = await until(() => ret.state, 6000, "retained-only state");
  console.log("INFO retained message delivery without hello on " + urls.join(", ") + ": " + (gotRet ? "yes" : "no (the hello catch-up covers it)"));
  ret.w.stop();

  // a wrong secret cannot read anything
  const evil = watcher(R.genSecret(), urls);
  await sleep(2500);
  check(!evil.state && evil.msgs.length === 0, "a watcher with another secret receives nothing");

  // plain broker view: the topic and payload leak no caption text
  const raw = [];
  const spy = mqtt.connect(urls[0], { clientId: "cap_spy" + Math.random().toString(36).slice(2, 8), timerVariant: "native" });
  await new Promise((r) => spy.on("connect", r));
  const d = await R.derive(secret);
  spy.subscribe(d.topic + "/+"); spy.on("message", (t, p) => raw.push(p.toString()));
  await sleep(1000);
  coach.send({ type: "final", text: "Water passing spy check" }); await sleep(2000);
  check(raw.length >= 1 && raw.every((s) => !/Good morning|passing|water/i.test(s)), "broker-side payload is ciphertext (" + raw.length + " packets seen by a third party on the topic, no plaintext)");
  spy.end(true);

  coach.stop(true); early.w.stop(); late.w.stop(); evil.w.stop();
  await sleep(1000);
  // after the coach cleared the retained message nothing should be left on the broker
  const after = watcher(secret, urls); await sleep(3000);
  check(!after.state, "retained state cleared when coach leaves with a new code");
  after.w.stop();
}

(async () => {
  const B = R.BROKERS;
  await scenario("primary only (emqx)", [B[0]]);
  await scenario("fallback only (hivemq)", [B[1]]);
  await scenario("both brokers (as the app runs)", B);
  console.log(failed ? "\n" + failed + " FAILED" : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
