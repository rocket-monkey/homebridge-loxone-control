/* eslint-disable no-undef */
/* eslint-disable no-console */
// Port the plugin's hooks onto a raw Loxone web-app bundle.
//
//   node scripts/patch-loxone-app.mjs <raw.js> <reference-patched.js> <out.js>
//
// Since Miniserver 17.3 the Control / StatesSrc base classes live in
// shared-app.js (before: scripts/legacy/comps.js). The patch has four parts,
// each applied at an anchor that must occur EXACTLY ONCE (else we abort
// rather than ship a half-patched bundle):
//   1. prelude  — window.LoxoneControlPlatformStatusSafe wrapper (prepended)
//   2. registry — after `this._initStatesSrc(),` in the Control constructor:
//                 push {control, uuidAction, type, name, room, cat,
//                 searchDescription, _sendCommand} onto window.collection
//   3. before   — first statement of newStatesReceived(x): raw states in
//   4. after    — after the try/catch inside the dedup branch of
//                 newStatesReceived: StatusSafe(this) on real changes only
// Prelude and registry snippet are lifted from an already-patched reference
// build so there is one source of truth for them.
import { readFileSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";

const [rawPath, refPath, outPath] = process.argv.slice(2);
if (!rawPath || !refPath || !outPath) {
  console.error("usage: patch-loxone-app.mjs <raw.js> <reference-patched.js> <out.js>");
  process.exit(2);
}
const raw = readFileSync(rawPath, "utf-8");
const ref = readFileSync(refPath, "utf-8");

const once = (haystack, needle, label) => {
  const n = haystack.split(needle).length - 1;
  if (n !== 1) {
    throw new Error(`anchor "${label}" found ${n}x (expected exactly 1)`);
  }
};
if (raw.includes("LoxoneControlPlatform")) {
  throw new Error("input already contains LoxoneControlPlatform hooks — not a raw bundle");
}

// --- lift prelude + registry snippet from the reference ---------------------
const preludeEnd = ref.indexOf("})();") + "})();".length;
const prelude = ref.slice(0, preludeEnd);
if (!prelude.includes("LoxoneControlPlatformStatusSafe")) {
  throw new Error("reference has no StatusSafe prelude");
}
const REG_START = "this._initStatesSrc(),";
const refRegFrom = ref.indexOf(REG_START + "window.collection");
const REG_END = "window.collection.push(item);}).call(this),";
const refRegTo = ref.indexOf(REG_END, refRegFrom);
if (refRegFrom < 0 || refRegTo < 0) {
  throw new Error("reference has no registry snippet");
}
const registry = ref.slice(refRegFrom + REG_START.length, refRegTo + REG_END.length);

// --- apply ------------------------------------------------------------------
let out = raw;

once(out, REG_START, "_initStatesSrc");
out = out.replace(REG_START, REG_START + registry);

const beforeRe = /newStatesReceived\(([A-Za-z_$][\w$]*)\)\{/g;
const beforeHits = [...out.matchAll(beforeRe)];
if (beforeHits.length !== 1) {
  throw new Error(`anchor "newStatesReceived" found ${beforeHits.length}x (expected exactly 1)`);
}
const arg = beforeHits[0][1];
out = out.replace(
  beforeHits[0][0],
  `${beforeHits[0][0]}window.LoxoneControlPlatformStatusBefore&&window.LoxoneControlPlatformStatusBefore(${arg});`,
);

const AFTER = `}}else console.log("'prepareStates' has to be overwritten from subclass!")`;
once(out, AFTER, "prepareStates-else");
out = out.replace(AFTER, "window.LoxoneControlPlatformStatusSafe(this);" + AFTER);

out = prelude + "\n" + out;
writeFileSync(outPath, out);
execFileSync(process.execPath, ["--check", outPath], { stdio: "inherit" });
console.log(
  `patched OK: ${outPath} (${out.length} bytes, +${out.length - raw.length}); newStatesReceived arg="${arg}"`,
);
