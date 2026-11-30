'use strict';
// ===========================================================================
// tools/page-smoke.js - RUN THE DASHBOARD'S OWN JAVASCRIPT AND CATCH THE THROW
// ===========================================================================
// Operator, for the hundredth time: "the charts yet again do not work."
//
// WHY THIS KEEPS HAPPENING. The page paints by walking a long list of set(id, value) calls. Any
// exception partway through ABORTS THE REST OF THE PAINT PASS, and the page has no error surface -
// so the untouched elements keep their MARKUP defaults, which are em dashes. The result is
// indistinguishable from "no data": a card that says "— trades — realized" looks like a quiet
// market, not a crashed paint. Every previous diagnosis here has ended with "a throw in paint()".
//
// THIS TOOL ends the guessing. It loads the page's own inline script into a Node VM with a DOM
// stub, feeds it the LIVE payload from the running server, calls the real paint() inside a
// try/catch, and then CHECKS WHAT ACTUALLY GOT PAINTED - not that the script parsed, but that the
// elements that should hold numbers hold numbers. It also exercises paintLedger() and
// paintBacktestRoster(), because those are the two most recently wired and the most likely to
// throw.
//
// Usage:  node tools/page-smoke.js            (BASE=http://127.0.0.1:8787)
// Exit code 1 on any throw or any wrongly-empty element, so it can gate a commit.
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const PAGE = process.env.PAGE || '/dry-home.html';   // LIVE's page is /live-home.html
const ROOT = path.join(__dirname, '..');

// ---- a DOM stub that remembers every text write, so "did it paint" is answerable ------------
function makeEl(id) {
  const el = {
    id, innerHTML: '', className: '', value: '',
    dataset: {}, style: {}, children: [], _text: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { el.children.push(c); return c; },
    removeChild() {}, remove() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; },
    focus() {}, blur() {}, select() {}, scrollIntoView() {},
    getContext() { return {}; }, toDataURL() { return ''; },
    getBoundingClientRect() { return { width: 300, height: 100, top: 0, left: 0 }; },
    offsetWidth: 300, offsetHeight: 100, clientWidth: 300, clientHeight: 100, width: 300, height: 100,
    parentNode: null, firstChild: null,
  };
  // textContent COERCES TO A STRING, exactly as the DOM does. A stub that keeps the raw value made
  // a lane showing "0" look identical to a lane showing nothing, because 0 is falsy and "0" is not
  // - which sent me chasing a card bug that did not exist.
  Object.defineProperty(el, 'textContent', {
    get() { return el._text; },
    set(v) { el._text = v == null ? '' : String(v); },
  });
  el.parentNode = { querySelector: () => null, appendChild: (c) => c, removeChild: () => {} };
  return el;
}
const ELEMENTS = new Map();
function el(id) { if (!ELEMENTS.has(id)) ELEMENTS.set(id, makeEl(id)); return ELEMENTS.get(id); }

(async () => {
  const html = await fetch(BASE + PAGE).then(r => r.text());
  const live = await fetch(BASE + '/api/live?book=dry').then(r => r.json());
  const ledger = live.ledger || {};
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const js = scripts.join('\n;\n');
  console.log('=== page-smoke ===');
  console.log('html bytes      : ' + html.length);
  console.log('inline js bytes : ' + js.length + '  (' + scripts.length + ' block(s))');
  console.log('payload         : ' + (live.strategy_cards || []).length + ' cards, ledger trades ' + ledger.trades);

  // ---- the stub context. Every id the page asks for exists, and remembers what it was told.
  const document = {
    getElementById: (id) => (id == null ? null : el(String(id))),
    createElement: (tag) => makeEl('created:' + tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    documentElement: el('documentElement'), body: el('body'), head: el('head'),
    cookie: '', readyState: 'complete',
  };
  const timers = { intervals: [], timeouts: [] };
  const realFetch = fetch;   // the Node global, before the page's own fetch is stubbed
  const ctx = {
    console, document,
    window: { addEventListener() {}, removeEventListener() {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, location: { href: BASE }, document, devicePixelRatio: 1 },
    location: { href: BASE, reload() {}, search: '' },
    navigator: { userAgent: 'page-smoke' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    // The page's own fetches are proxied to the REAL server, so the smoke test exercises the real
    // payloads rather than empty stubs - a stub that returns {} would make every chart "unbound"
    // and the test would fail for the wrong reason.
    fetch: async (u) => {
      const url = String(u).startsWith('http') ? String(u) : BASE + String(u);
      const r = await realFetch(url);
      return { ok: r.ok, status: r.status, json: async () => r.json(), text: async () => r.text() };
    },
    EventSource: class { constructor() {} addEventListener() {} close() {} },
    Chart: class { constructor() {} destroy() {} update() {} },
    setInterval: (fn) => { timers.intervals.push(fn); return timers.intervals.length; },
    setTimeout: (fn) => { timers.timeouts.push(fn); return timers.timeouts.length; },
    clearInterval() {}, clearTimeout() {},
    JSON, Math, Date, Object, Array, String, Number, Boolean, RegExp, Error, isNaN, isFinite, parseFloat, parseInt,
    encodeURIComponent, decodeURIComponent,
  };
  ctx.window.window = ctx.window;
  ctx.globalThis = ctx;

  const failures = [];
  const check = (name, cond, detail) => {
    if (cond) console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : ''));
    else { failures.push(name); console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); }
  };

  // ---- does the page's own script even evaluate?
  try {
    vm.createContext(ctx);
    vm.runInContext(js, ctx, { filename: 'dry-home-inline.js', timeout: 10000 });
    check('the page inline script evaluates', true, 'no top-level throw');
  } catch (e) {
    check('the page inline script evaluates', false, String(e && e.message));
    console.log('\n' + (e && e.stack || e));
    process.exit(1);
  }

  // ---- THE TEST THAT MATTERS: call the real paint() and see whether it finishes.
  const call = (label, fnName, arg) => {
    const fn = ctx[fnName];
    // A feature the page does not have is NOT a failure. LIVE and DRY are twins at different
    // stages - LIVE has no series registry yet, so demanding a stamp there would report a broken
    // page when the truth is "not ported". Absence is reported as SKIP; only a THROW is a failure.
    if (typeof fn !== 'function') { console.log('SKIP  ' + label + '  [' + fnName + ' not in this page]'); return 'skip'; }
    try { fn(arg); check(label + ' runs without throwing', true); return true; }
    catch (e) {
      check(label + ' runs without throwing', false, String(e && e.message));
      console.log('      ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n      '));
      return false;
    }
  };

  call('paint(payload)', 'paint', live);
  call('paintBacktestRoster(roster)', 'paintBacktestRoster', live.backtest_roster);
  if (typeof ctx.paintLedger === 'function') call('paintLedger(ledger)', 'paintLedger', ledger);
  // THE REAL CYCLE, in order. The registry has to load BEFORE the sparks are drawn, because
  // drawSeriesChart refuses to draw without a server series - so a test that calls paint() alone
  // would report every canvas as unstamped and blame the page for the test's own ordering.
  if (typeof ctx.loadSeries === 'function') {
    try { await ctx.loadSeries(); check('loadSeries() resolves', true, 'registry fetched and painters ran'); }
    catch (e) { check('loadSeries() resolves', false, String(e && e.message)); }
  }
  call('drawSparks() after the registry', 'drawSparks', live.strategy_cards);

  // ---- and now: did the numbers actually land, or is a card still showing its markup default?
  const dash = '\u2014';
  const cards = live.strategy_cards || [];
  const dead = [];
  for (const c of cards) {
    const t = el('c-' + c.name + '-trades').textContent;
    const wr = el('c-' + c.name + '-win').textContent;
    const hb = el('hb-' + c.name).textContent;
    if (t === dash || !t) dead.push(c.name + ':trades');
    if ((c.win_rate != null) && (wr === dash || !wr)) dead.push(c.name + ':win_rate');
    if (!hb || hb === 'proof: ' + dash) dead.push(c.name + ':proof');
  }
  check('every strategy card got its numbers painted', dead.length === 0,
    dead.length ? ('still at markup defaults: ' + dead.slice(0, 8).join(', ')) : cards.length + ' cards painted');
  const cert = el('c-certainty-trades').textContent;
  check('the certainty card is not the one left behind', cert !== dash && cert !== '',
    'c-certainty-trades = "' + cert + '"');

  // ---- the canvas stamps: a chart with no series stamp is a chart that drew nothing. Only asked
  //      of a page that HAS the series registry - an older twin is not broken for lacking it.
  if (typeof ctx.seriesForId !== 'function') {
    console.log('SKIP  canvas series stamps  [this page has no series registry]');
  } else {
    const unstamped = [];
    for (const c of cards) {
      const cv = el('spark-' + c.name);
      const ds = cv.dataset || {};
      if (!ds.series && !ds.source) unstamped.push('spark-' + c.name);
    }
    check('every card canvas was drawn from a server series', unstamped.length === 0,
      unstamped.length ? ('no series stamp on: ' + unstamped.join(', ')) : cards.length + ' canvases stamped');
  }

  console.log('\n================ page-smoke: ' + (failures.length ? (failures.length + ' FAILED') : 'all passed') + ' ================');
  if (failures.length) console.log('failures: ' + failures.join(', '));
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('page-smoke crashed:', e && e.stack || e); process.exit(2); });
