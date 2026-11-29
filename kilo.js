'use strict';
// Kilo AI Gateway client (OpenAI-compatible). Real LLM calls for the analysis
// features. The account has no credits, so only free-tier models work: the
// chain below tries the requested model, the configured model, then the known
// free ids, and treats an empty completion as a failed attempt.
const { ENV } = require('./kalshi');

const usageLog = [];
let LAST_OK = null; // the last provider/model that actually answered (surfaced in /api/health)

// ---------------------------------------------------------------------------
// PROVIDER CHAIN (2026-11-28: the Kilo gateway tokens died - HTTP 401 on
// /chat/completions - so the client now walks a provider chain and uses the
// first one that answers. Verified live: DeepSeek ALT1 (200) and the OpenRouter
// free tier (10 live :free models). Read-only: this never places an order.
// ---------------------------------------------------------------------------
function providers() {
  const out = [];
  const push = (base, token, models) => {
    if (!base || !token) return;
    out.push({ base: String(base).replace(/\/+$/, ''), token: String(token), models: (models || []).map(s => String(s).trim()).filter(Boolean) });
  };
  // ORDER (2026-11-28): the WORKING providers first, the legacy Kilo gateway
  // last. Kilo's tokens are dead (401 on /chat/completions), and with Kilo first
  // every call burned ~5 slow failed attempts before falling through, which blew
  // the request timeout. OpenRouter free -> DeepSeek -> Kilo.
  // 1. OpenRouter free tier (key verified live; 10 live :free models).
  push(ENV.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    ENV.OPENROUTER_API_KEY || ENV.OPENROUTER_API_KEY_KAI_MIRROR,
    (ENV.OPENROUTER_FREE_MODELS ? String(ENV.OPENROUTER_FREE_MODELS).split(',') : [
      'nvidia/nemotron-3.5-lightning:free', 'recursive/flint-v1.0:free', 'baidu/ernie-5.5-flash-preview:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free',
    ]));
  // 2. DeepSeek (keyed fallback; ALT1 verified live 2026-11-28).
  push(ENV.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    ENV.DEEPSEEK_API_KEY_ALT1 || ENV.DEEPSEEK_API_KEY,
    (ENV.DEEPSEEK_MODELS ? String(ENV.DEEPSEEK_MODELS).split(',') : ['deepseek-flash', 'deepseek-chat']));
  // 3. Kilo gateway (legacy - dead tokens today, kept so a revived token wins again).
  push(ENV.KILO_BASE_URL, ENV.KILO_TOKEN, [
    ...(ENV.KILO_MODEL_FALLBACKS ? String(ENV.KILO_MODEL_FALLBACKS).split(',') : []),
    'kilo-auto/free', 'openrouter/free', 'nvidia/nemotron-3.5-lightning:free', 'liquid/lfm-2.5-2.6b:free',
  ]);
  if (!out.length) out.push({ base: 'https://ai-gateway.kilo.ai/api/v1', token: '', models: ['kilo-auto/free'] });
  return out;
}

// Back-compat helpers (some tools import these).
function bases() { return providers().map(p => p.base); }
function modelChain(requested) {
  const chain = [];
  const push = m => { if (m && chain.indexOf(m) === -1) chain.push(m); };
  push(requested); push(ENV.KILO_MODEL);
  if (ENV.KILO_MODEL_FALLBACKS) String(ENV.KILO_MODEL_FALLBACKS).split(',').forEach(s => push(s.trim()));
  for (const p of providers()) for (const m of p.models) push(m);
  return chain;
}

async function chatOnce(base, token, model, body) {
  const url = base.replace(/\/+$/, '') + '/chat/completions';
  const r = await fetch(url, {
    signal: AbortSignal.timeout(9000), // TIMEOUT GUARD: a hung LLM fetch stalled the lane tick forever
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (token || '') },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ' :: ' + text.slice(0, 180));
  let j = null;
  try { j = JSON.parse(text); } catch (e) { throw new Error('bad json from ' + base); }
  const choice = (j.choices && j.choices[0]) || {};
  const msg = choice.message || {};
  const content = msg.content || msg.reasoning || '';
  return { j, content, model: j.model || model };
}

async function chat(messages, opts) {
  opts = opts || {};
  const requested = [];
  const push = m => { if (m && requested.indexOf(m) === -1) requested.push(m); };
  push(opts.model); push(ENV.KILO_MODEL);
  const attempts = [];
  let lastErr = null;
  for (const p of providers()) {
    const chain = requested.concat(p.models).filter((m, i, a) => m && a.indexOf(m) === i);
    for (const model of chain) {
      const body = { model, messages, max_tokens: opts.max_tokens || 700 };
      if (opts.temperature != null) body.temperature = opts.temperature;
      const started = Date.now();
      try {
        const out = await chatOnce(p.base, p.token, model, body);
        if (!String(out.content || '').trim()) {
          attempts.push(model + ' @ ' + p.base.replace('https://', '') + ': empty completion');
          continue;
        }
        const u = out.j.usage || {};
        const rec = {
          at: new Date().toISOString(),
          strategy: opts.strategy || 'analysis',
          query_type: opts.query_type || 'recommendations',
          model: out.model, requested: model, base: p.base,
          calls: 1, tokens: u.total_tokens || 0,
          prompt_tokens: u.prompt_tokens || 0, completion_tokens: u.completion_tokens || 0,
          cost: 0, ms: Date.now() - started,
        };
        usageLog.push(rec);
        if (usageLog.length > 500) usageLog.shift();
        LAST_OK = { model: out.model, base: p.base, at: rec.at };
        return { text: out.content, usage: u, model: out.model, requested: model, base: p.base, ms: rec.ms, raw: out.j, attempts };
      } catch (e) {
        lastErr = e;
        attempts.push(model + ' @ ' + p.base.replace('https://', '') + ': ' + (e.message || e));
      }
    }
  }
  const err = lastErr || new Error('llm: every provider/model failed');
  err.attempts = attempts;
  throw err;
}

function usage() {
  const consumers = new Map();
  let tokens = 0, calls = 0;
  for (const r of usageLog) {
    calls += 1; tokens += r.tokens || 0;
    const key = r.strategy + '|' + r.query_type;
    const cur = consumers.get(key) || { strategy: r.strategy, query_type: r.query_type, calls: 0, tokens: 0, cost: 0, last_at: '' };
    cur.calls += 1;
    cur.tokens += r.tokens || 0;
    cur.last_at = r.at;
    consumers.set(key, cur);
  }
  return {
    total_calls: calls,
    total_tokens: tokens,
    total_cost: 0,
    model: ENV.KILO_MODEL || 'kilo-auto/free',
    consumers: Array.from(consumers.values()),
  };
}

function active() { return LAST_OK; }

module.exports = { chat, usage, modelChain, bases, active };
