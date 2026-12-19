// UI test of the STATIC (GitHub Pages) build in jsdom, over the real public MQTT brokers.
// Serve the built folder first, e.g.:  python3 -m http.server 8123 --directory ~/projects/robroth-site-pages
// Run: NODE_PATH=<dir with jsdom>/node_modules node tests/dom_test_static.js [http://127.0.0.1:8123/captions/]
const { JSDOM, VirtualConsole } = require("jsdom");
const BASE = process.argv[2] || "http://127.0.0.1:8123/captions/";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
async function page(hash, opts = {}) {
  const html = await (await fetch(BASE)).text();
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/getContext|not implemented|Could not parse CSS/i.test(String(e.message))) errors.push(hash + ": " + e.message); });
  const dom = new JSDOM(html, {
    url: BASE + hash, runScripts: "dangerously", resources: "usable", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      Object.defineProperty(w, "crypto", { value: require("crypto").webcrypto, configurable: true }); w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
      w.__capMqttOpts = { timerVariant: "native" };   // no Worker in jsdom
      w.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {} });
      w.confirm = () => true;
      w.__vib = []; Object.defineProperty(w.navigator, "vibrate", { value: (p) => { w.__vib.push(p); return true; } });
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
const say = (w, text, final) => { const rec = w.__recs[w.__recs.length - 1]; const res = [{ transcript: text }]; res.isFinal = final; rec.onresult({ resultIndex: 0, results: [res] }); };
const check = (c, what) => { console.log((c ? "PASS " : "FAIL ") + what); if (!c) process.exitCode = 1; };
const txt = (w, id) => w.document.getElementById(id).textContent;
async function until(f, ms) { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(150); } return false; }

(async () => {
  const coach = await page("#/speak", { speech: true });
  check(coach.CAPTIONS.static === true, "static flag on");
  check(coach.document.getElementById("lips-box").hidden, "lip reading hidden in the static build");
  const code = txt(coach, "room-code");
  check(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(code), "coach shows a 16-character code: " + code);
  const link = txt(coach, "watch-link");
  check(link === BASE + "#/watch/" + code.replace(/-/g, ""), "watch link = page + #/watch/secret: " + link);
  check(await until(() => coach.document.getElementById("speak-net").className.includes("ok"), 20000), "coach connection dot goes green");

  coach.document.getElementById("mic").click(); await sleep(100);
  say(coach, "now passing drill", false); await sleep(100);
  say(coach, "now passing drill", true);
  await sleep(500);

  // her phone opens the QR/link (late join, after the words were said)
  const her = await page(new URL(link).hash);
  check(await until(() => /passing/i.test(txt(her, "screen")), 20000), "late-joining watcher caught up: " + JSON.stringify(txt(her, "screen").slice(0, 60)));
  check(await until(() => /live/i.test(txt(her, "hud-status")), 20000), "watch status says Live: " + txt(her, "hud-status"));

  say(coach, "water break everyone", true);
  check(await until(() => /water break everyone/i.test(txt(her, "screen")), 15000), "new final appears live on her phone");
  check(await until(() => /water break/i.test(her.document.querySelector("#screen .drill .name").textContent), 5000), "drill banner shown");
  coach.document.getElementById("type-text").value = "typed hello";
  coach.document.getElementById("type-form").dispatchEvent(new coach.Event("submit", { cancelable: true }));
  check(await until(() => /typed hello/.test(txt(her, "screen")), 15000), "typed message arrives");

  // second phone joining by typing the code
  const typed = await page("#/watch");
  typed.document.getElementById("join-code").value = code.toLowerCase();
  typed.document.getElementById("join-form").dispatchEvent(new typed.Event("submit", { cancelable: true }));
  check(await until(() => /typed hello/.test(txt(typed, "screen")), 20000), "typing the code (lower case, dashes) joins and catches up");
  typed.document.getElementById("join-code");
  const bad = await page("#/watch");
  bad.document.getElementById("join-code").value = "ABCD";
  bad.document.getElementById("join-form").dispatchEvent(new bad.Event("submit", { cancelable: true }));
  check(/16/.test(txt(bad, "join-err")), "a short code is refused with a message");

  // her reply buttons over the encrypted relay
  const btns = [...her.document.querySelectorAll("#rp-grid .rb")];
  check(btns.length === 8 && !her.document.getElementById("reply-panel").hidden, "her phone shows 8 reply buttons (static build)");
  const wb = btns.find((b) => b.dataset.reply === "💧 Water");
  wb.dispatchEvent(new her.Event("pointerdown", { cancelable: true })); await sleep(200); wb.dispatchEvent(new her.Event("pointerup", { cancelable: true })); await sleep(800);
  check(coach.document.getElementById("reply-overlay").hidden, "static: a short bump sends nothing");
  wb.dispatchEvent(new her.Event("pointerdown", { cancelable: true })); await sleep(700);
  check(/Sent ✓/.test(txt(her, "rp-status")), "static: her screen says Sent ✓");
  check(await until(() => !coach.document.getElementById("reply-overlay").hidden && txt(coach, "ro-text") === "💧 Water", 15000), "static: coach banner shows 💧 Water with the time " + txt(coach, "ro-time"));
  check(coach.__vib.length === 1, "static: coach vibrated once (both brokers deduped)");
  coach.document.getElementById("reply-overlay").dispatchEvent(new coach.Event("click", { bubbles: true }));
  check(coach.document.getElementById("reply-overlay").hidden && /Water/.test(txt(coach, "replies-recent")), "static: dismissed, and kept in the recent list");
  coach.document.getElementById("edit-replies").click();
  coach.document.getElementById("reply-text").value = "🍎 Snack\n✅ Yes";
  coach.document.getElementById("save-replies").click();
  check(await until(() => her.document.querySelectorAll("#rp-grid .rb").length === 2, 15000), "static: edited reply list reaches her phone");

  check(errors.length === 0, "no script errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
