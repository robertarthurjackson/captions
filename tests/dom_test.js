// End-to-end UI smoke test in jsdom against a running server, with a fake SpeechRecognition.
// Usage: NODE_PATH=<dir with jsdom> node tests/dom_test.js [base]
const { JSDOM, VirtualConsole } = require("jsdom");
const BASE = process.argv[2] || "http://127.0.0.1:8099";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let errors = [];
async function page(hash, opts = {}) {
  const html = await (await fetch(BASE + "/")).text();
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/getContext|not implemented/i.test(String(e.message))) errors.push(hash + ": " + e.message); });
  vc.on("error", (e) => errors.push(hash + " console.error: " + e));
  const dom = new JSDOM(html, {
    url: BASE + "/" + hash, runScripts: "dangerously", resources: "usable", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.AbortController = AbortController;
      w.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {} });
      w.confirm = () => true;
      if (opts.camera) {
        // fake camera + recorder: every "recording" is a real GRID clip of a man saying "... blue ..."
        const clip = require("fs").readFileSync(opts.camera);
        const f0 = w.fetch;
        w.fetch = (u, o) => { if (o && o.body && o.body.constructor && o.body.constructor.name === "Blob") o = Object.assign({}, o, { body: clip }); return f0(u, o); };
        w.localStorage.setItem("cap.drills", JSON.stringify(["passing / pass", "dribbling", "shooting / shoot", "water break / water", "blue", "green", "red", "white"]));
        Object.defineProperty(w.navigator, "mediaDevices", { value: { getUserMedia: async () => ({ active: true, getTracks: () => [] }) } });
        w.HTMLMediaElement.prototype.play = () => Promise.resolve();
        w.MediaRecorder = class { constructor() { this.state = "inactive"; this.mimeType = "video/mp4"; } static isTypeSupported(m) { return m === "video/mp4"; }
          start() { this.state = "recording"; } stop() { this.state = "inactive"; this.ondataavailable({ data: new w.Blob(["x".repeat(3000)], { type: "video/mp4" }) }); this.onstop(); } };
      }
      if (opts.speech) {
        w.__recs = [];
        w.webkitSpeechRecognition = class { constructor() { w.__recs.push(this); } start() { setTimeout(() => this.onstart && this.onstart(), 5); } abort() { setTimeout(() => this.onend && this.onend(), 5); } stop() { this.abort(); } };
      }
    },
  });
  await new Promise((r) => dom.window.addEventListener("load", r));
  await sleep(300);
  return dom.window;
}
const say = (w, text, final) => {
  const rec = w.__recs[w.__recs.length - 1];
  const res = [{ transcript: text }]; res.isFinal = final;
  rec.onresult({ resultIndex: 0, results: [res] });
};
const check = (cond, what) => { console.log((cond ? "PASS " : "FAIL ") + what); if (!cond) process.exitCode = 1; };

(async () => {
  const coach = await page("#/speak", { speech: true, camera: process.env.CLIP });
  await sleep(500);
  const code = coach.document.getElementById("room-code").textContent;
  check(/^[A-Z2-9]{4}$/.test(code), "coach page made room " + code);
  check(coach.document.querySelectorAll("#drill-buttons button").length >= 4, "drill buttons drawn");
  check(coach.document.getElementById("watch-link").textContent.endsWith("/w/" + code), "watch link shown");

  const her = await page("#/watch/" + code);
  await sleep(1500);
  check(/room/i.test(her.document.getElementById("hud-status").textContent), "watch status: " + her.document.getElementById("hud-status").textContent);

  coach.document.getElementById("mic").click();
  await sleep(100);
  check(/Stop/.test(coach.document.getElementById("mic").textContent), "mic button shows listening");
  say(coach, "okay line up for passing", false);
  await sleep(1500);
  const drillTxt = () => her.document.querySelector("#screen .drill .name").textContent;
  const cur = () => (her.document.querySelector("#screen .line.cur") || {}).textContent;
  check(cur() === "okay line up for passing", "her screen shows interim: " + cur());
  check(drillTxt() === "passing", "drill detected from speech and synced: " + drillTxt());
  check(coach.document.querySelector("#drill-buttons button.cur").textContent === "passing", "coach drill button highlighted");
  say(coach, "Okay line up for passing", true);
  await sleep(1200);
  check(cur() === "Okay line up for passing" && !her.document.querySelector("#screen .line.interim"), "final replaces interim");

  // auto-restart when recognition ends on its own
  const n = coach.__recs.length; coach.__recs[n - 1].onend();
  await sleep(800);
  check(coach.__recs.length === n + 1, "recognition auto-restarted after end");

  [...coach.document.querySelectorAll("#drill-buttons button")].find((b) => b.textContent === "water break").click();
  await sleep(1200);
  check(drillTxt() === "water break", "tapped drill reaches her phone: " + drillTxt());
  check(her.document.querySelector("#screen .drill").classList.contains("flash"), "drill banner flashes on change");

  coach.document.getElementById("type-text").value = "Great job everyone";
  coach.document.getElementById("type-form").dispatchEvent(new coach.Event("submit", { cancelable: true }));
  await sleep(1200);
  check(cur() === "Great job everyone", "typed message reaches her phone");

  const fs0 = her.getComputedStyle(her.document.getElementById("screen")).getPropertyValue("--fs");
  her.document.getElementById("font-up").click();
  check(her.localStorage.getItem("cap.fs") && her.document.getElementById("screen").style.getPropertyValue("--fs") !== fs0, "font + works and is remembered (" + her.localStorage.getItem("cap.fs") + "px)");

  if (process.env.CLIP) {
    const hold = coach.document.getElementById("lips-hold");
    hold.dispatchEvent(new coach.Event("pointerdown", { cancelable: true }));
    await sleep(400);
    check(hold.classList.contains("on"), "lips: hold button records");
    hold.dispatchEvent(new coach.Event("pointerup", { cancelable: true }));
    for (let i = 0; i < 40 && !/drill: blue/.test(coach.document.getElementById("lips-msg").textContent); i++) await sleep(250);
    check(/drill: blue/.test(coach.document.getElementById("lips-msg").textContent), "lips: server read the clip -> " + coach.document.getElementById("lips-msg").textContent);
    await sleep(1200);
    check(drillTxt() === "blue", "lips: drill from lip reading reaches her phone: " + drillTxt());
  }

  const solo = await page("#/solo", { speech: true });
  await sleep(200);
  say(solo, "time for shooting", true);
  await sleep(100);
  check(solo.document.querySelector("#screen .drill .name").textContent === "shooting", "solo mode detects drill locally");

  check(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
