// tiny CDP driver: node cdp.js  (uses global WebSocket); exports launch()
const { spawn } = require("child_process");
const http = require("http");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (u) => new Promise((res, rej) => http.get(u, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on("error", rej));
async function launch(port = 9333) {
  require("fs").rmSync("/tmp/cdp-prof-" + port, { recursive: true, force: true });
  const p = spawn("/home/household/chrome-libs/chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=" + port, "--user-data-dir=/tmp/cdp-prof-" + port, "about:blank"], { stdio: "ignore", detached: true });
  for (let i = 0; i < 50; i++) { try { await getJSON(`http://127.0.0.1:${port}/json/version`); break; } catch (e) { await sleep(200); } }
  async function newPage(url, w = 390, h = 740, ctxOpts = {}) {
    const t = await new Promise((res, rej) => { const rq = http.request(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => res(JSON.parse(b))); }); rq.on("error", rej); rq.end(); });
    const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
    let id = 0; const pend = new Map(); const errs = [];
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } else if (d.method === "Runtime.exceptionThrown") errs.push(JSON.stringify(d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description || d.params.exceptionDetails.text)); };
    const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    await cmd("Runtime.enable"); await cmd("Page.enable");
    await cmd("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: true });
    await cmd("Emulation.setTouchEmulationEnabled", { enabled: true });
    await cmd("Page.addScriptToEvaluateOnNewDocument", { source: ctxOpts.pre || "" });
    await cmd("Page.navigate", { url }); await sleep(1200);
    const ev = async (expr) => { const r = await cmd("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails)); return r.result.result.value; };
    const shot = async (file) => { const r = await cmd("Page.captureScreenshot", { format: "png" }); require("fs").writeFileSync(file, Buffer.from(r.result.data, "base64")); };
    const navigate = async (u) => { await cmd("Page.navigate", { url: u }); await sleep(1000); };
    return { ev, shot, errs, navigate, cmd, close: () => ws.close() };
  }
  return { newPage, kill: () => { try { process.kill(-p.pid); } catch (e) {} } };
}
module.exports = { launch, sleep };
