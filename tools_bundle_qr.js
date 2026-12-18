// Bundles the QR encoder vendored in npm's qrcode-terminal into site/vendor/qr.js (run once with node).
const fs = require("fs");
const d = "/usr/local/lib/node_modules/npm/node_modules/qrcode-terminal/vendor/QRCode";
let out = "/* QR encoder by Kazuhiko Arase (MIT, http://www.d-project.com/), as vendored in qrcode-terminal 0.12.0. Bundled for the browser by tools_bundle_qr.js. */\n" +
  "(function(){var M={},C={};function req(n){n=n.replace(/^\\.\\//,'').replace(/\\.js$/,'');if(n===''||n==='.')n='index';if(C[n])return C[n].exports;var m=C[n]={exports:{}};M[n](m,m.exports);return m.exports;}\n";
for (const f of fs.readdirSync(d)) {
  const n = f.replace(/\.js$/, "");
  out += "M[" + JSON.stringify(n) + "]=function(module,exports){var require=req;\n" + fs.readFileSync(d + "/" + f, "utf8") + "\n};\n";
}
out += "var Q=req('index'),L=req('QRErrorCorrectLevel');window.makeQR=function(text,level){var q=new Q(-1,L[level||'M']);q.addData(text);q.make();var n=q.getModuleCount(),rows=[];for(var r=0;r<n;r++){var row=[];for(var c=0;c<n;c++)row.push(q.isDark(r,c));rows.push(row);}return rows;};})();\n";
fs.mkdirSync("site/vendor", { recursive: true });
fs.writeFileSync("site/vendor/qr.js", out);
