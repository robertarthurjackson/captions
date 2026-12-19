// Headless-Chrome two-page check (coach + her phone) that message 2 replaces message 1 for each way of moving on.
// Needs a running server.py (self-hosted flavour):  python3 server.py 8191   then:  node tests/clear_next_check.js [http://host:port]
// Uses a tiny CDP driver (/tmp/cdp.js is a copy of tests/cdp.js) with ~/chrome-libs/chrome.
const { launch, sleep } = require("./cdp.js");
const ORIGIN = process.argv[2] || "8191";
const check = (c, what) => { console.log((c ? "PASS " : "FAIL ") + what); if (!c) process.exitCode = 1; };
(async () => {
  const b = await launch(9335);
  const coach = await b.newPage(`http://localhost:${ORIGIN}/#/speak`, 390, 740, { pre: "window.__recs=[];window.SpeechRecognition=window.webkitSpeechRecognition=class{constructor(){window.__recs.push(this)}start(){setTimeout(()=>this.onstart&&this.onstart(),5)}abort(){setTimeout(()=>this.onend&&this.onend(),5)}stop(){this.abort()}};" });
  await sleep(1500);
  let code = "";
  for (let i = 0; i < 40 && !/^[A-Z0-9]{4}$/.test(code); i++) { await sleep(250); code = await coach.ev("document.getElementById('room-code').textContent"); }
  console.log("room", code);
  const her = await b.newPage(`http://127.0.0.1:${ORIGIN}/#/watch/${code}`);
  await sleep(1500);
  const type = (t) => coach.ev(`(()=>{const i=document.getElementById('type-text');i.value=${JSON.stringify(t)};document.getElementById('type-form').dispatchEvent(new Event('submit',{cancelable:true}));})()`);
  const say = (t, fin) => coach.ev(`(()=>{const r=window.__recs[window.__recs.length-1];const x=[{transcript:${JSON.stringify(t)}}];x.isFinal=${!!fin};r.onresult({resultIndex:0,results:[x]});})()`);
  const click = (w, sel) => w.ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const screen = async () => JSON.parse(await her.ev(`JSON.stringify({drill:document.querySelector('#screen .drill .name').textContent,shown:!document.querySelector('#screen .drill').classList.contains('none'),lines:[...document.querySelectorAll('#screen .line')].map(e=>e.textContent)})`));
  const waitFor = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { const s = await screen(); if (f(s)) return s; await sleep(150); } return screen(); };

  await click(coach, "#mic"); await sleep(100);
  const setAuto = (on) => coach.ev(`(()=>{const c=document.getElementById('auto-next');c.checked=${on};c.dispatchEvent(new Event('change'))})()`);
  check(await coach.ev("document.getElementById('auto-next').checked"), "auto-replace toggle defaults ON");

  // A1: typed text, new drill replaces drill and text
  await type("lets do passing"); let s = await waitFor((s) => s.drill === "passing" && s.lines.length === 1);
  check(s.drill === "passing" && s.lines.join() === "lets do passing", "typed 1 shows with drill banner: " + JSON.stringify(s));
  await type("now dribbling please"); s = await waitFor((s) => s.drill === "dribbling");
  check(s.drill === "dribbling" && s.lines.join() === "now dribbling please", "typed 2 (new drill) replaces text and banner: " + JSON.stringify(s));
  // A2: new sentence with no drill clears the old banner and words
  await type("great effort everyone"); s = await waitFor((s) => !s.shown);
  check(!s.shown && s.lines.join() === "great effort everyone", "typed 3 (no drill) clears old banner and text: " + JSON.stringify(s));
  // A3: same drill repeated is re-sent and replaces the text
  await type("passing"); await sleep(300); await type("passing again"); s = await waitFor((s) => s.lines.join() === "passing again");
  check(s.drill === "passing" && s.lines.length === 1 && s.lines[0] === "passing again", "same drill twice: new text replaces old: " + JSON.stringify(s));
  // A4: speech via the drill matcher
  await say("water break now", false); await say("water break now", true); s = await waitFor((s) => s.drill === "water break");
  check(s.drill === "water break" && s.lines.join() === "water break now", "speech 1 (drill matcher) replaces typed: " + JSON.stringify(s));
  await sleep(2800);
  await say("everybody sit down", true); s = await waitFor((s) => s.lines.join() === "everybody sit down");
  check(!s.shown && s.lines.join() === "everybody sit down", "speech 2 (no drill, after a pause) clears banner and old words: " + JSON.stringify(s));
  await say("and be quiet", true); s = await waitFor((s) => s.lines.length === 2);
  check(s.lines.join() === "everybody sit down,and be quiet", "phrases within 2.5 s stack as one instruction: " + JSON.stringify(s));
  // A5: drill button replaces
  await click(coach, "#drill-buttons button[data-d='shooting']"); s = await waitFor((s) => s.drill === "shooting");
  check(s.drill === "shooting" && s.lines.length === 0, "drill button replaces banner and clears words: " + JSON.stringify(s));

  // toggle off: old stays
  await setAuto(false);
  await type("one"); await type("two"); s = await waitFor((s) => s.lines.length === 2);
  check(s.lines.join() === "one,two" && s.drill === "shooting", "toggle OFF: old words and banner stay (old behaviour): " + JSON.stringify(s));
  await setAuto(true);

  // B: coach Clear / Next button
  const nb = await coach.ev("(()=>{const b=document.getElementById('next-btn');const r=b.getBoundingClientRect();return JSON.stringify({w:r.width,h:r.height,t:b.textContent})})()");
  console.log("next button", nb);
  await click(coach, "#next-btn"); s = await waitFor((s) => !s.shown && s.lines.length === 0);
  check(!s.shown && s.lines.length === 0, "coach Clear / Next clears banner and text: " + JSON.stringify(s));
  await type("after next"); s = await waitFor((s) => s.lines.join() === "after next");
  check(s.lines.join() === "after next", "a message after Clear / Next shows");

  // C: her tap clears locally, a reply button hold is untouched, then a new message shows
  await type("passing for her tap"); s = await waitFor((s) => s.drill === "passing");
  await click(her, "#screen"); s = await screen();
  check(!s.shown && s.lines.length === 0, "her tap on the screen clears banner and text locally: " + JSON.stringify(s));
  await her.ev("document.querySelector('#rp-grid .rb').dispatchEvent(new Event('pointerdown',{cancelable:true}))");
  await sleep(100); await her.ev("document.querySelector('#rp-grid .rb').dispatchEvent(new Event('pointerup',{cancelable:true}))");
  const fillOk = await her.ev("!!document.querySelector('#rp-grid .rb')");
  check(fillOk, "reply buttons still there (tap outside #screen does not interfere)");
  const tapHud = await her.ev("(()=>{const l=document.querySelector('#screen .lines');return !!l && !document.getElementById('rp-grid').closest('#screen')})()");
  check(tapHud, "reply panel is outside the tap-to-clear area");
  await type("fresh after her tap"); s = await waitFor((s) => s.lines.join() === "fresh after her tap");
  check(s.lines.join() === "fresh after her tap", "new message appears after she cleared: " + JSON.stringify(s));

  await her.shot("/tmp/final-her.png"); await coach.shot("/tmp/final-coach.png");
  check(her.errs.length === 0 && coach.errs.length === 0, "no page errors " + JSON.stringify([her.errs, coach.errs]));
  b.kill(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
