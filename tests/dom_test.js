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
      for (const k in (opts.ls || {})) w.localStorage.setItem(k, opts.ls[k]);
      w.__vib = []; Object.defineProperty(w.navigator, "vibrate", { value: (p) => { w.__vib.push(p); return true; } });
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

  // ---- her reply buttons ----
  const $$ = (w, sel) => [...w.document.querySelectorAll(sel)];
  const rbtn = (t) => $$(her, "#rp-grid .rb").find((b) => b.dataset.reply === t);
  const ev = (w, el, type) => el.dispatchEvent(new w.Event(type, { cancelable: true, bubbles: true }));
  check($$(her, "#rp-grid .rb").length === 8 && !her.document.getElementById("reply-panel").hidden, "her screen shows 8 reply buttons by default");
  check(her.document.getElementById("v-screen").classList.contains("rp-open"), "caption area makes room for the buttons (rp-open)");
  ev(her, rbtn("✅ Yes"), "pointerdown"); await sleep(150); ev(her, rbtn("✅ Yes"), "pointerup"); await sleep(700);
  check(coach.__vib.length === 0 && coach.document.getElementById("reply-overlay").hidden, "a quick bump sends nothing");
  check(rbtn("✅ Yes").querySelector(".fill").style.transform === "scaleX(0)", "the fill resets when released early");
  ev(her, rbtn("✅ Yes"), "pointerdown"); await sleep(200);
  check(rbtn("✅ Yes").classList.contains("holding") && rbtn("✅ Yes").querySelector(".fill").style.transform === "scaleX(1)", "holding shows the fill");
  await sleep(600);
  check(/Sent ✓/.test(her.document.getElementById("rp-status").textContent) && rbtn("✅ Yes").classList.contains("sent"), "her screen says Sent ✓: " + her.document.getElementById("rp-status").textContent);
  ev(her, rbtn("✅ Yes"), "pointerup");
  await sleep(1500);
  const ov = coach.document.getElementById("reply-overlay");
  check(!ov.hidden && coach.document.getElementById("ro-text").textContent === "✅ Yes" && /\d/.test(coach.document.getElementById("ro-time").textContent), "coach sees the reply big with the time: " + coach.document.getElementById("ro-time").textContent);
  check(coach.__vib.length === 1, "coach phone vibrated");
  check(/Yes/.test(coach.document.getElementById("replies-recent").textContent), "coach recent-replies list has it");
  ov.dispatchEvent(new coach.Event("click", { bubbles: true }));
  check(ov.hidden, "tap dismisses the banner");
  // coach edits the list: it reaches her phone, and a reply from the new list works
  coach.document.getElementById("edit-replies").click();
  coach.document.getElementById("reply-text").value = "🍎 Snack\n✅ Yes\n❌ No";
  coach.document.getElementById("save-replies").click();
  await sleep(1500);
  check($$(her, "#rp-grid .rb").length === 3 && !!rbtn("🍎 Snack"), "edited reply list reaches her phone (3 buttons)");
  ev(her, rbtn("🍎 Snack"), "pointerdown"); await sleep(750); ev(her, rbtn("🍎 Snack"), "pointerup");
  await sleep(1500);
  check(!ov.hidden && coach.document.getElementById("ro-text").textContent === "🍎 Snack" && /Snack/.test(coach.document.getElementById("replies-recent").textContent), "reply from the edited list arrives");
  ov.dispatchEvent(new coach.Event("click", { bubbles: true }));
  her.document.getElementById("rp-toggle").click();
  check(her.document.getElementById("reply-panel").hidden && !her.document.getElementById("v-screen").classList.contains("rp-open"), "toggle collapses the buttons");
  her.document.getElementById("rp-toggle").click();
  check(!her.document.getElementById("reply-panel").hidden, "toggle expands them again");
  // a coach phone that reloads gets the latest reply back from the server
  const coach2 = await page("#/speak", { speech: true, ls: { "cap.room": coach.localStorage.getItem("cap.room") } });
  await sleep(1500);
  check(coach2.document.getElementById("room-code").textContent === code && coach2.document.getElementById("ro-text").textContent === "🍎 Snack", "reloaded coach phone still gets the latest reply");

  const solo = await page("#/solo", { speech: true });
  await sleep(200);
  say(solo, "time for shooting", true);
  await sleep(100);
  check(solo.document.querySelector("#screen .drill .name").textContent === "shooting", "solo mode detects drill locally");
  check(solo.document.getElementById("reply-panel").hidden, "solo: reply buttons start collapsed");
  solo.document.getElementById("rp-toggle").click();
  const sb = [...solo.document.querySelectorAll("#rp-grid .rb")].find((b) => b.dataset.reply === "👍");
  sb.dispatchEvent(new solo.Event("pointerdown", { cancelable: true })); await sleep(700);
  check(!solo.document.getElementById("reply-overlay").hidden && solo.document.getElementById("ro-text").textContent === "👍" && solo.__vib.length === 1, "solo: reply banner and vibration on the same phone");

  check(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
