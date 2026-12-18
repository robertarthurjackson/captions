// node tests/test_matcher.js : checks drill detection on sample phrases (pulls code out of site/app.js)
const src = require("fs").readFileSync(__dirname + "/../site/app.js", "utf8");
const pick = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const code = pick("const DEFAULT_DRILLS", "const drillList") + pick("const drillName", "\n/* ----------------") +
  pick("function makeMatcher", "/* ---------------- speech") + "\nmodule.exports={makeMatcher,DEFAULT_DRILLS};";
const M = {}; new Function("module", code)(M);
const m = M.exports.makeMatcher(M.exports.DEFAULT_DRILLS);
const cases = [["ok everyone grab a ball we are doing passing now", "passing"], ["time for a water break", "water break"],
  ["after dribbling we will do some shots", "shooting"], ["Let us warm-up first", "warm up"], ["WARM UP", "warm up"],
  ["nothing here", ""], ["pass it then shoot", "shooting"], ["great defence", "defense"], ["passport", ""]];
let bad = 0;
for (const [t, want] of cases) { const got = m(t); if (got !== want) bad++; console.log((got === want ? "PASS " : "FAIL ") + JSON.stringify(t) + " -> " + JSON.stringify(got)); }
process.exit(bad ? 1 : 0);
