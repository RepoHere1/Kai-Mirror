#!/usr/bin/env node
/**
 * sa300-recal.js - calibrate this page's reds and oranges for the operator's monitor.
 *
 * Operator: "everything on live html that is told to be red or orange needs to be a more real red
 * not brownish, this monitor is a samsung syncmaster sa300 so adj colors to the defectivness of
 * this monitor."
 *
 * WHY THE REDS WERE BROWN. Both dashboards used a DARK red family for everything meaning loss or
 * danger - --down #a10000 (161,0,0), --live #8a0303 (138,3,3), --blood #a10000, #a30808 in the JS,
 * and rgba(161,0,0,.20) / rgba(168,10,10,.13) tints. Those are low-LUMINANCE saturated reds, which
 * is exactly the range a budget TN panel cannot render: the SA300 has a narrow gamut and a warm cast,
 * so the red primary runs out of gamut, green and blue pick up panel leakage, and the hue slides
 * toward orange - which is what brown IS, a dark red with green in it. The fix is LUMINANCE, not more
 * saturation (pushing a #a10000 harder only drives it further out of gamut):
 *
 *     #ff2b2b   r=255 g=43 b=43   <- bright red, G and B low AND EQUAL so the hue cannot drift orange
 *
 * ORANGE IS GONE TOO: #FF6600 (255,102,0), #FFA500 (255,165,0) and #ffd9a0 (255,217,160) all sat next
 * to a weak red primary and read brown/tan. They now belong to the red family - warnings use #ff4a3d,
 * one step brighter than the loss red, so severity is distinguishable BY BRIGHTNESS rather than by
 * hue, the only axis this panel is reliable on.
 *
 * GOLDS ARE DELIBERATELY LEFT ALONE (#ffd700/#ffc700/#ffed4e/#ffdd00 and their rgba tints): high
 * luminance yellows are the one hue range a warm panel renders faithfully, and they carry a different
 * meaning (mode indicator, the animated ring, labels).
 *
 * USAGE:  node tools/sa300-recal.js [page.html]         (default: this repo's dashboard page)
 *         node tools/sa300-recal.js --check [page.html]  (verify only, write nothing)
 * Exit code 1 if any dark-red or orange VALUE survives. Safe to re-run: it is idempotent.
 *
 * COMMENT-AWARE, because documentation is allowed to name the old values - this header does. Swaps
 * are applied only to code, never inside block or line comments, and the self-check strips comments
 * before scanning. An earlier version excluded a hardcoded line range instead; that silently rots the
 * moment someone edits the comment above it, so it is gone.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_PAGE = fs.existsSync(path.join(ROOT, 'dry-home.html')) ? 'dry-home.html' : 'live-home.html';
const CHECK_ONLY = process.argv.includes('--check');
const argv = process.argv.slice(2).filter(a => a !== '--check');
const FILE = path.resolve(ROOT, argv[0] || DEFAULT_PAGE);

// [pattern, replacement]. Nothing here can match a well-formed colour it should not touch.
const SWAPS = [
  [/rgba\(161,\s*0,\s*0,/g, 'rgba(255,43,43,'],     // the --blood / #a10000 tints
  [/rgba\(168,\s*10,\s*10,/g, 'rgba(255,43,43,'],   // .pill.no / button.danger tints
  [/rgba\(255,\s*180,\s*84,/g, 'rgba(255,74,61,'],  // amber tints -> red warning
  [/rgba\(255,\s*102,\s*0,/g, 'rgba(255,43,43,'],   // live-mode orange glow
  [/rgba\(255,\s*165,\s*0,/g, 'rgba(255,43,43,'],   // month-button orange and its chart
  [/#FF6600/g, '#ff2b2b'],                          // orange border/text
  [/#ff6600/g, '#ff2b2b'],
  [/#FFA500/g, '#ff2b2b'],
  [/#ffa500/g, '#ff2b2b'],
  [/#ffd9a0/g, '#ffb3b3'],                          // pale tan text -> light red
  [/#a30808/g, '#ff2b2b'],                          // the JS loss colour
  [/#a10000/g, '#ff2b2b'],                          // the --down value and the down-trend chart line
  [/#8a0303/g, '#ff2b2b'],
  [/#ffb454/g, '#ff4a3d'],                          // --amber -> red warning
];
const LABELS = ['--blood/#a10000 tints', 'pill/danger tints', 'amber tints', 'orange glow',
  'orange (165,0)', '#FF6600', '#ff6600', '#FFA500', '#ffa500', '#ffd9a0 tan',
  '#a30808 JS red', '#a10000 red', '#8a0303 red', '#ffb454 amber'];
// Any of these surviving in CODE means the job is not done.
const OFFENDERS = /rgba\(161,\s*0,\s*0,|rgba\(168,\s*10,\s*10,|rgba\(255,\s*180,\s*84,|rgba\(255,\s*102,\s*0,|rgba\(255,\s*165,\s*0,|#a10000|#8a0303|#a30808|#ff6600|#ffa500|#ffd9a0|#ffb454/gi;

// Walk the source once and report, per character, whether it is CODE or COMMENT. '://' is a URL, not
// a line comment, so it is excluded from the line-comment rule.
function walk(src, onCode) {
  let i = 0, inBlock = false, inLine = false;
  const n = src.length;
  while (i < n) {
    const c = src[i], c2 = src[i + 1];
    if (inBlock) { if (c === '*' && c2 === '/') { inBlock = false; i += 2; continue; } i++; continue; }
    if (inLine) { if (c === '\n') inLine = false; i++; continue; }
    if (c === '/' && c2 === '*') { inBlock = true; i += 2; continue; }
    if (c === '/' && c2 === '/' && src[i - 1] !== ':') { inLine = true; i += 2; continue; }
    onCode(i, c); i++;
  }
}
// Code-only mask, for deciding whether a match is in code (indices refer to the ORIGINAL string).
function codeMask(src) {
  const mask = new Uint8Array(src.length);
  walk(src, (i) => { mask[i] = 1; });
  return mask;
}
// Code-only TEXT, for the final check (built from scratch, so replacement length changes cannot
// shift it - the amber tint replacement is one character shorter than the original).
function stripComments(src) {
  let out = '';
  walk(src, (i, c) => { out += c; });
  return out;
}

const src = fs.readFileSync(FILE, 'utf8');
const mask = codeMask(src);

// Collect every match that lands in code, then apply them left-to-right (overlaps dropped).
const hits = [];
SWAPS.forEach(function (swap, k) {
  const re = swap[0];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (mask[m.index]) hits.push({ at: m.index, len: m[0].length, to: swap[1], k: k });
  }
});
hits.sort(function (a, b) { return a.at - b.at; });

const counts = SWAPS.map(function () { return 0; });
let out = '', cursor = 0;
hits.forEach(function (h) {
  if (h.at < cursor) return;                 // overlaps a replacement already applied
  out += src.slice(cursor, h.at) + h.to;
  cursor = h.at + h.len;
  counts[h.k]++;
});
out += src.slice(cursor);

const total = counts.reduce(function (a, b) { return a + b; }, 0);
console.log('sa300-recal : ' + path.basename(FILE) + (CHECK_ONLY ? '   [--check]' : ''));
console.log('  swaps applied : ' + total);
LABELS.forEach(function (l, k) { if (counts[k]) console.log('    ' + l.padEnd(22) + ' x' + counts[k]); });

// The self-check runs on CODE ONLY, so documentation naming the old values cannot fail it.
const left = stripComments(out).match(OFFENDERS) || [];
if (left.length) {
  const uniq = [...new Set(left.map(function (x) { return x.toLowerCase(); }))];
  console.log('  RESULT: FAIL - ' + left.length + ' dark-red/orange value(s) survived in code: ' + uniq.join(', '));
  if (!CHECK_ONLY) fs.writeFileSync(FILE, out);
  process.exit(1);
}
console.log('  RESULT: CLEAN - no dark-red or orange value remains in code (comments excluded)');
if (CHECK_ONLY) console.log('  (--check: nothing written)');
else if (total) { fs.writeFileSync(FILE, out); console.log('  written: ' + FILE); }
else console.log('  nothing to do - already calibrated');


